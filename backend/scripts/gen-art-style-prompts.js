/**
 * 画风素材提示词生成脚本（P0）
 *
 * 作用：对 agent-types.json 中每个画风，生成 6 份素材 md（avatar/views/portrait/scene/prop/video），
 * 内容按「词类分流」从既有数据派生：
 *   - 渲染态质感基底（按 detectRenderKind 判定，短语表手工维护）
 *   - 画风专属段 categoryHints[asset]（直迁，质量最高）
 *   - 族级段 artStyleCategoryHints[asset]（直迁）
 *   - promptHint 短语按词类分流（光影/胶片词只进 scene/video；皮肤发丝词只进 avatar/video…）
 *
 * 用法：node backend/scripts/gen-art-style-prompts.js [--check]
 *   默认生成/覆盖 md；--check 只跑 lint 不写文件。
 * ⚠️ 人工精修后不要再跑本脚本（会覆盖人工修改）；需重建时删除 art-styles 目录再跑。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const JSON_PATH = path.join(ROOT, 'src/assets/presets/drama/workflow/agent-types.json');
const OUT_DIR = path.join(ROOT, 'src/assets/prompts/drama/art-styles');
const ASSETS = ['avatar', 'views', 'portrait', 'scene', 'prop', 'video'];
const ASSET_NAME = { avatar: '头像', views: '多视图', portrait: '形象照', scene: '场景', prop: '道具', video: '视频' };

// ---------- detectRenderKind 词表（与 characters.service.ts 同源） ----------
const CEL_SIGNALS = ['三渲二', 'cel-shading', 'cel-shaded', 'cel shading'];
const D3_SIGNALS = ['3d动漫', '3d动画', '3d动', '皮克斯', 'pixar', '梦工厂', 'dreamworks', '迪士尼3d', '照明娱乐', 'illumination', '原神', '星穹铁道', '二次元3d', '国漫3d', '三渲二', '卡通渲染', 'cel-shading', 'cel shading', '3dcg', '3d cg'];
const D2_SIGNALS = ['动漫', '动画', '漫画', 'anime', '新海诚', '吉卜力', '宫崎骏', '京阿尼', '京都动画', '扳机社', 'TRIGGER', 'MAPPA', '飞碟社', 'Ufotable', '赛璐', 'Q版', '卡通', '二次元', '2D动', 'webtoon', '韩漫', '骨头社', 'bones', 'madhouse', 'shaft', '今敏', '汤浅政明', '汤浅', '大友克洋', '阿基拉', 'akira', '庵野秀明', '福音战士'];
const PA_SIGNALS = ['水彩', '油画', '水墨', '浮世绘', '插画', '绘本', '印象派', '蜡笔', '马赛克', '拜占庭', '文艺复兴', '达芬奇', '米开朗基罗', '达利', '马格利特', '丙烯', '版画', '手绘'];

function detectKind(text) {
  const t = (text || '').toLowerCase();
  if (CEL_SIGNALS.some((s) => t.includes(s.toLowerCase()))) return 'anime3d_cel';
  if (D3_SIGNALS.some((s) => t.includes(s.toLowerCase()))) return 'anime3d';
  if (D2_SIGNALS.some((s) => t.includes(s.toLowerCase()))) return 'anime2d';
  if (PA_SIGNALS.some((s) => t.includes(s.toLowerCase()))) return 'painting';
  return 'photo';
}

// ---------- 渲染态质感基底（正向短语，按素材 × 渲染态；源自 PROMPTS.md 各质感段的短语化提炼） ----------
const BASE_POS = {
  photo: {
    avatar: '写实摄影质感，真实皮肤纹理与自然毛孔，原相机真实感',
    views: '写实摄影质感，真实织物质感与人体比例',
    portrait: '写实摄影质感，服装材质与年代质感真实',
    scene: '写实摄影质感，真实材质与自然光影层次',
    prop: '写实摄影质感，真实材质与使用痕迹，产品级细节',
    video: '写实实拍质感，真实运动模糊，自然光影',
  },
  anime2d: {
    avatar: '2D动漫赛璐璐平涂上色，清晰线条描边，色块化明暗，分缕发丝色块',
    views: '2D动漫赛璐璐平涂上色，清晰线条描边，色块化明暗',
    portrait: '2D动漫赛璐璐平涂上色，服装色块明快，清晰线条',
    scene: '2D动漫背景画质感，清晰线条，色彩明快通透',
    prop: '2D动漫道具质感，清晰线条描边，干净色块',
    video: '2D动漫作画质感，赛璐璐平涂，逐帧手绘作画感',
  },
  anime3d: {
    avatar: '3D动画电影级CG渲染，三维体积造型，卡通渲染面，柔和明暗过渡',
    views: '3D动画电影级CG渲染，三维体积造型，材质细腻',
    portrait: '3D动画电影级CG渲染，织物质感细腻',
    scene: '3D动画电影级场景渲染，全局光照，体积氛围',
    prop: '3D动画电影级道具渲染，材质细腻，柔和反光',
    video: '3D动画电影级渲染，运动流畅，柔和全局光照',
  },
  anime3d_cel: {
    avatar: '三渲二卡通渲染（cel-shading），面部块面明暗，干净轮廓线，柔和体积阴影',
    views: '三渲二卡通渲染（cel-shading），体块明暗分明，干净轮廓线',
    portrait: '三渲二卡通渲染（cel-shading），服装块面明暗，干净轮廓线',
    scene: '三渲二卡通渲染场景，色彩通透，光影层次柔和',
    prop: '三渲二卡通渲染道具，干净色块与轮廓',
    video: '三渲二卡通渲染动画，块面明暗运动连贯，干净轮廓线',
  },
  painting: {
    avatar: '手绘绘画质感，笔触与颜料痕迹，绘画化柔和塑造',
    views: '手绘绘画质感，笔触痕迹，绘画化服饰塑造',
    portrait: '手绘绘画质感，织物手绘痕迹，笔触自然',
    scene: '手绘绘画场景质感，笔触与色彩层次',
    prop: '手绘绘画道具质感，颜料痕迹自然',
    video: '手绘绘画动画质感，笔触流动感',
  },
};

// ---------- 渲染态负向基底 ----------
const BASE_NEG = {
  // 写实态负向：排除非写实渲染 + 磨皮假面；**绝不能含 photorealistic**（那是写实态自身的目标）
  photo: 'anime, cartoon, painting, illustration, 3d render, 磨皮, 过度美颜, 塑料感皮肤, anime cel-shading',
  anime2d: 'photorealistic, realistic photo, 3d render, 真实毛孔照片质感, 厚重写实笔触',
  anime3d: 'photorealistic, realistic photo, flat 2d illustration, line art, 2D平面平涂',
  anime3d_cel: 'photorealistic, realistic photo, flat 2d illustration, line art, heavy black outline, 真人实拍质感',
  painting: 'photorealistic, realistic photo, 3d render, anime cel-shading, 赛璐璐平涂',
};

// ---------- 词类分流词典 ----------
// 每类 = 命中即打标签；标签决定短语可进入哪些素材
// 通用（无标签命中）= 渲染方式/色调/题材词 → 全素材
const LEX = [
  { tag: 'expression', words: ['表情', '神态', '笑容', '微笑', '情绪', '生动的'], assets: [] },
  // 场景图契约严禁人物：含「人物」的短语不进 scene（头像/多视图/形象照/道具/视频照常）
  { tag: 'human', words: ['人物'], assets: ['avatar', 'views', 'portrait', 'prop', 'video'] },
  { tag: 'light', words: ['暖光', '冷光', '逆光', '侧光', '顶光', '黄金时段', '低角度', '长投影', '光效', '打光', '体积光', '全局光照', '主光', '光源', '暗调', '光影', '逆光边缘', '低角度暖阳', '光线', '高光溢出', '暗部', '光斑', '自然光', '人造光', '灯光', '轮廓光', '光溢', '打光'], assets: ['scene', 'prop', 'video'] },
  { tag: 'film', words: ['胶片颗粒', '颗粒', '景深', '暗角', '柔光朦胧', '虚化', '焦外', '胶片质感', '朦胧', '长镜头', '手持'], assets: ['scene', 'video'] },
  { tag: 'bg', words: ['背景', '空间层次', '接触阴影', '地面', '环境', '留白'], assets: ['scene'] },
  { tag: 'skin', words: ['皮肤', '肌理', '毛孔', '发丝', '五官', '面部', '头饰', '妆容', '头部'], assets: ['avatar', 'video'] },
  { tag: 'cloth', words: ['服装', '服饰', '鞋履', '饰物', '织物', '刺绣', '纹样', '衣'], assets: ['views', 'portrait', 'video'] },
  { tag: 'building', words: ['建筑', '室内', '陈设', '家具', '榫卯'], assets: ['scene'] },
  { tag: 'prop', words: ['器物', '器型', '胎体', '包浆', '铸造'], assets: ['prop'] },
];

/** 短语 → 可进入的素材集合（null = 全素材通用） */
function phraseAssets(phrase) {
  let allowed = null;
  for (const { words, assets } of LEX) {
    if (words.some((w) => phrase.includes(w))) {
      allowed = allowed === null ? new Set(assets) : new Set([...allowed].filter((a) => assets.includes(a)));
      if (allowed.size === 0) return new Set();
    }
  }
  return allowed;
}

// 画风专属段/族级段直迁时，同样跑一遍词类守卫：按分句过滤（丢违规分句、保合规分句，不整段丢弃）
function guardSentence(sentence, asset) {
  const clauses = sentence.split(/[，；]/).map((c) => c.trim()).filter(Boolean);
  // 元指令句：描述「该怎么写提示词」而非「画面怎么画」（如「五官比例与线条处理服务于所选画风的
  // 造型语言」「发型与妆容的刻画服务于角色识别度」），直迁进图片提示词/兜底追加时是纯噪声
  const META_RE = /服务于|经过造型提炼|纵深靠|可读的形象符号|作为造型核心/;
  const kept = clauses.filter((c) => {
    if (META_RE.test(c)) return false;
    const allowed = phraseAssets(c);
    return allowed === null || allowed.has(asset);
  });
  return kept.length ? kept.join('，') : null;
}

// ---------- lint ----------
const BAN_WORDS = ['五官精致', '比例写实', '皮肤光滑', '恐怖谷'];
const ANCHOR = {
  photo: ['写实', '实拍'],
  anime2d: ['赛璐璐', '2D动漫', '作画'],
  anime3d: ['3D', 'CG'],
  anime3d_cel: ['三渲二', 'cel-shading'],
  painting: ['绘画', '手绘', '水彩', '油画', '水墨'],
};
// 互斥渲染词对（排除句式「非XX」跳过）
const MUTEX_PAIRS = [
  [/赛璐璐|平涂|2D动漫/, /3D渲染|CG渲染|3D动画电影/],
];

function lintOne(asset, kind, pos, neg) {
  const problems = [];
  // 1. 该素材禁入的词类
  for (const { tag, words, assets } of LEX) {
    if (assets.includes(asset)) continue;
    for (const w of words) {
      if (pos.includes(w)) problems.push(`禁入词类[${tag}]: ${w}`);
    }
  }
  // 2. 造型评判禁词
  for (const w of BAN_WORDS) {
    if (pos.includes(w) && !pos.includes('非' + w)) problems.push(`禁词: ${w}`);
  }
  // 3. 渲染态锚词
  if (!ANCHOR[kind].some((a) => pos.includes(a))) problems.push(`缺渲染态锚词(${kind}): ${ANCHOR[kind].join('/')}`);
  // 4. 长度
  if (pos.length < 15) problems.push(`正向过短(${pos.length}字)`);
  if (pos.length > 260) problems.push(`正向过长(${pos.length}字)`);
  // 5. 互斥渲染词（跳过「非XX」句式）
  const cleanPos = pos.replace(/非[^，。]*/g, '');
  for (const [reA, reB] of MUTEX_PAIRS) {
    if (reA.test(cleanPos) && reB.test(cleanPos)) problems.push('互斥渲染词共存');
  }
  // 场景 md 禁「人物」（场景图契约严禁人物，画风词不得引入）
  if (asset === 'scene' && pos.includes('人物')) problems.push('禁词: 场景画风含「人物」');
  if (!neg || neg.length < 5) problems.push('负向缺失');
  return problems;
}

// ---------- 生成 ----------
const agentTypes = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
const CHECK_ONLY = process.argv.includes('--check');

let total = 0, ok = 0; const failures = [];
for (const t of agentTypes) {
  for (const art of t.artStyles || []) {
    const kind = detectKind((art.promptHint || '') + ' ' + (art.name || ''));
    // promptHint 短语分流
    const phrases = (art.promptHint || '').split(/[，,；;、]/).map((s) => s.trim()).filter(Boolean);
    const byAsset = {}; ASSETS.forEach((a) => (byAsset[a] = []));
    for (const p of phrases) {
      const allowed = phraseAssets(p);
      if (allowed === null) { ASSETS.forEach((a) => byAsset[a].push(p)); }
      else { for (const a of allowed) if (byAsset[a] && !byAsset[a].includes(p)) byAsset[a].push(p); }
    }
    for (const asset of ASSETS) {
      // 组装：专属段 → 族级段 → promptHint 分流短语 → 渲染态基底
      const own = art.categoryHints && art.categoryHints[asset] ? guardSentence(art.categoryHints[asset], asset) : null;
      const fam = t.artStyleCategoryHints && t.artStyleCategoryHints[asset] ? guardSentence(t.artStyleCategoryHints[asset], asset) : null;
      const parts = [];
      if (own) parts.push(own);
      if (fam && (!own || !own.includes(fam.slice(0, 12)))) parts.push(fam);
      const hintPhrases = byAsset[asset].filter((p) => !parts.some((seg) => seg.includes(p)));
      if (hintPhrases.length) parts.push(hintPhrases.join('，'));
      // 基底按短语去重：hint 分流短语已表达的（如「三渲二卡通渲染（cel-shading）」）不再重复追加；
      // 仅补齐 hint 没覆盖的渲染方式短语（最多 3 条），控制正向总长
      const posText = parts.join('，');
      const baseParts = BASE_POS[kind][asset].split('，');
      const missingBase = baseParts.filter((bp) => !posText.includes(bp) && !baseParts.some((o) => o !== bp && o.includes(bp) && posText.includes(o)));
      const pos = posText.length > 200 ? posText : (posText ? [posText, ...missingBase.slice(0, 3)].join('，') : BASE_POS[kind][asset]);
      const neg = BASE_NEG[kind];
      total++;
      const problems = lintOne(asset, kind, pos, neg);
      if (problems.length) { failures.push({ id: art.id, asset, problems }); continue; }
      ok++;
      if (CHECK_ONLY) continue;
      const dir = path.join(OUT_DIR, art.id);
      fs.mkdirSync(dir, { recursive: true });
      const header = `<!-- 由 backend/scripts/gen-art-style-prompts.js 自动生成（渲染态：${kind}）；人工精修后请勿重跑该脚本覆盖 -->\n`;
      const body = `## 正向\n${pos}\n\n## 负向\n${neg}\n`;
      fs.writeFileSync(path.join(dir, `${asset}.md`), header + body);
    }
  }
}

console.log(`总计 ${total} 份，lint 通过 ${ok} 份，失败 ${failures.length} 份`);
if (failures.length) {
  const byProblem = {};
  for (const f of failures) for (const p of f.problems) {
    const key = p.replace(/[::].*/, '');
    (byProblem[key] = byProblem[key] || []).push(`${f.id}/${f.asset}`);
  }
  for (const [k, v] of Object.entries(byProblem)) console.log(`\n[${k}] ${v.length} 份 → ${v.slice(0, 12).join(', ')}${v.length > 12 ? ' …' : ''}`);
  process.exit(1);
}
