# 提示词借鉴来源与许可声明

> 本文件不是提示词，任何链路都不会加载它。它只记录 `cinema/`（电影叙事）与 `atmosphere/`（氛围影像）两个提示词集在 2026-11-30 的升级中，借鉴了哪些开源项目的**方法**。
>
> **处理原则**：全部内容用自己的话重写，没有整段复制任何仓库的文本；外部仓库范文里的人名与示例一律没有带进来。
> **以后再借鉴外部提示词项目**：先查许可证（只用 MIT / Apache-2.0 / CC-BY 这类允许商用与改编的），再到这里登记一行。

## 一、借鉴了方法的仓库

star 数为 2026-11-30 的值。

| 仓库 | 许可证（版权声明见各仓库 LICENSE） | 借鉴的方法 | 落到的文件 |
|---|---|---|---|
| [wuwangzhang1216/DirectorSKILL](https://github.com/wuwangzhang1216/DirectorSKILL) · 444 | MIT · Copyright (c) 2026 wangzhang-wu | 走位（距离即台词、权力写在站位里、纵深代替剪切、唯一移动者、三人以上的轴线、机位高度跟画外那个人的眼睛）；切镜的语法（30° 规则、出入画方向、已完成的动作不重演）；AI 视频的失败模式与替换法；机位高度写成看得见的结果 | cinema：`shared/SHOT_LANGUAGE.md`、`shared/DIRECTING_CORE.md` |
| [zenstory-ai/drama-skills](https://github.com/zenstory-ai/drama-skills) · 5209 | MIT · Copyright (c) 2026 drama-skills contributors | 表演的先后顺序与可见线索的数量；多人同受冲击时的反应时差；画面位置与朝向的写法；每镜明确终态；道具全程在画内不被遮挡；人物进画先有一小部分在画内 | cinema / atmosphere：`shared/SHOT_LANGUAGE.md`、`shared/DIRECTING_CORE.md` |
| [eternityspring/shuohao-skills](https://github.com/eternityspring/shuohao-skills) · 7328 | Apache-2.0 | 场景的一致性锚点；按空间真实的保养水平写磨损；声景也是动作指令；一场戏开场时谁在哪、坐着还是站着的站位连续性 | cinema / atmosphere：`workflow/SCRIPT_PARSING.md`、`shared/SHOT_LANGUAGE.md`；cinema：`workflow/EPISODE_GENERATION.md` |
| [jtydhr88/screenwriting-skills](https://github.com/jtydhr88/screenwriting-skills) · 2218 | MIT · Copyright (c) 2026 Terry Jia | 对白是行动；晚进早出；过渡的第三要素；道具贯穿链的自检；同一个地方走两遍；小津的画外事件、空镜分场、结尾逐层退场；契诃夫的每个声音都有来处 | cinema：`shared/SCRIPT_CRAFT.md`、`shared/DIRECTING_CORE.md`；atmosphere：`shared/SCRIPT_CRAFT.md` |
| [Shanyin-ai/shanyin-screenwriting-master](https://github.com/Shanyin-ai/shanyin-screenwriting-master) · 1554 | MIT · Copyright (c) 2026 Shanyin-ai | 故事从中间开始、第一场戏就是态度；文艺片幕内的六步推进；情节松紧与情感轻重可以错开；手法的聚焦与递进 | cinema / atmosphere：`shared/SCRIPT_CRAFT.md` |
| [Shanyin-ai/shanyin-director-master](https://github.com/Shanyin-ai/shanyin-director-master) · 658 | MIT · Copyright (c) 2026 Shanyin | 动作—反应的几种变体；切镜连接的逻辑；克制不等于匀速；是枝裕和、阿巴斯、阿彼察邦、塔可夫斯基等导演方法中的可执行部分（人走后空画框停留、重复的取景每次不同、窗中窗、人物的碎片） | cinema：`shared/SHOT_LANGUAGE.md`；atmosphere：`shared/DIRECTING_CORE.md` |
| [smixs/visual-skills](https://github.com/smixs/visual-skills) · 787 | **CC-BY-4.0** · 作者 Serge Shima | 每镜的三个物理细节（环境压力、身体或物态的微变化、声音或母题），改编为两种模式的「主体之外画面里至少还有一样东西在动」「每镜至少两样东西在变」与氛围影像的「每一拍有一个承载情绪的空间事实」；五个锚，改编为氛围影像一集里的锚物、断裂、终像 | atmosphere：`shared/SCRIPT_CRAFT.md`、`shared/SHOT_LANGUAGE.md`；cinema：`shared/SHOT_LANGUAGE.md`（改编自 Serge Shima 的 smixs/visual-skills，CC BY 4.0） |
| [HBAI-Ltd/Toonflow-app](https://github.com/HBAI-Ltd/Toonflow-app) · 23222 | MIT · Copyright (c) 2026 HBAI-Ltd | 提示词的句子层写法：只放可执行动词与可核对的量和位置；一句一个动作；同一信息只出现一次；每个镜头自含；否定改正面 | cinema / atmosphere：`shared/DIRECTING_CORE.md` |
| [lixiaoxiao9888-create/manju-laoli-skill](https://github.com/lixiaoxiao9888-create/manju-laoli-skill) · 3404 | MIT · Copyright (c) 2026 Short-Drama Director Suite contributors | 角色「千人一面」的三个根因与四项同类排异；光源要有来处；体积光的双检；纵深不靠雾；空间决定景别；已完成的动作不重演。**只借通用概念，没有照抄整段**（该包自述整合了来源不明的第三方内容） | cinema / atmosphere：`workflow/SCRIPT_PARSING.md`；atmosphere：`shared/SHOT_LANGUAGE.md` |
| [62656456/ai-film-skills](https://github.com/62656456/ai-film-skills) · 162 | Apache-2.0 | 氛围词具体化（「压抑」写成层高、窗的大小、光到不到哪里）；磨损按空间的实际保养水平写；天气与水痕落在真正暴露的位置 | cinema / atmosphere：`workflow/SCRIPT_PARSING.md` |
| [adoria111/emma-screenwriting-skills](https://github.com/adoria111/emma-screenwriting-skills) · 16 | MIT · Copyright (c) 2026 艾玛短剧 | 台词逐句判断贡献（删掉之后，剧情、人物、关系、情绪、表演五样里有没有一样受损） | cinema：`workflow/SCRIPT_GENERATION.md`、`workflow/SCRIPT_REVIEW.md`、`directives/THINKING_GUIDES.md` |
| [HKUDS/ViMax](https://github.com/HKUDS/ViMax) · 13066 | MIT · Copyright (c) 2025 | 画面元素要写出在画框内的位置与朝向；看不见的不写 | cinema / atmosphere：`shared/DIRECTING_CORE.md` |

## 二、看过但没有采用文本的

| 仓库 | 原因 |
|---|---|
| chatfire-AI/huobao-drama · 18104 | CC BY-NC-SA 4.0，不允许商用 |
| OpenMontageInc/OpenMontage · 84293 | AGPL-3.0；定位是代码渲染的动效视频，与剧本分镜无关 |
| ArcReel/ArcReel · 6843 | AGPL-3.0 |
| popopo-99/zy-cinematic-realism · 738 | CC BY-NC 4.0 |
| MiniMax-AI/MiniMax-H3 · 12329 | 官方视频提示词指南，只用来核对本系统与视频模型衔接的口径，没有写入任何模板 |
| weibo-job/guagua-animation-skills · 45 | MIT；读过，内容被上面的仓库覆盖 |

## 三、许可说明

- MIT 与 Apache-2.0：允许修改、商用与再分发，要求再分发时保留版权声明与许可声明。上表保留了各仓库的版权行，完整的许可全文见各仓库的 LICENSE 文件。
- CC-BY-4.0：允许改编与商用，要求署名。`atmosphere/shared/SCRIPT_CRAFT.md`（三个锚）与两种模式的 `shared/SHOT_LANGUAGE.md`（每镜的物理细节）改编自 Serge Shima 的 smixs/visual-skills（CC BY 4.0），此处署名。
- 本仓库自身的许可证不因这些借鉴而改变。
