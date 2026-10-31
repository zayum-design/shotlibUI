# 画外音护栏(本项目补充规则,冲突时优先级高于上文官方指南)

> 针对反复出现的缺陷:画外音(司仪/广播/旁白/电话音等"只闻其声、不见其人"的台词)
> 被 H3 指派给画面中可见角色配音,出现可见角色张嘴说画外音的穿帮。
> 即使已按官方规范写了 "unseen ... says in an off-screen voiceover" 仍可能穿帮,
> 必须同时满足以下全部规则;本规则与官方指南冲突时,以本规则为准。

## 规则 1:画外音说话人编号与可见主体编号强制错位

- 当视频中同时存在编号可见主体 `<Subject 1..N>` 和画外音说话人时,
  画外音说话人的 `(Sx)` 编号必须从 **N+1** 开始依次分配
  (如共 6 个 Subject,画外音用 `(S7)`、第二个画外音源用 `(S8)`),
  **严禁**给画外音分配与任何可见主体编号相同的 `(Sx)`。
- 原因:`(S1)` 会被视频模型极大概率高绑定到 `<Subject 1>`,
  这是画外音被角色"代说"的首要根因。
- 可见主体亲自说话时仍写 `<Subject N> (Sx)` 绑定形式,
  但其 `(Sx)` 同样不得与画外音已占用的编号相同。

## 规则 2:画外音说话人只允许"纯声音"描述,禁止任何可视化属性

- 在 subject_definitions / detailed_description 中描述画外音说话人时,
  只写声线属性:性别感、音高、音色、语速、口音、情绪、职业化程度、
  扩音方式(如 `over the amplified sound system` / `through the hall speakers`)。
- 禁止写年龄、长相、身高、服装、站位、手势等任何可视化属性,
  禁止暗示其在画面中存在身体或位置。
- 输入提示词中的"年龄未知""看不见人"等,必须转化为纯声线描述
  (如 `an unseen professional male announcer`),不得保留"年龄未知"字样,
  不得写 `The unseen male emcee, ... (S7)` 之后又补任何外貌/年龄信息。

## 规则 3:每个画外音 `<d>` 块三重锚定

每个画外音 `<d>` 块必须同时满足以下三点,缺一不可:

1. 说话人短语使用官方固定句式 `says in an off-screen voiceover`
   (或 `announces / intones / declares in an off-screen voiceover` 等动词变体),
   并明确声源是扩音设备(如 `over the amplified hall sound system`);
2. `<d>` 块之后**紧接着**一句明确声明:**画面中所有可见角色**的嘴唇保持闭合、
   没有任何可见角色的口型与该声音同步(不能只声明"对应角色"闭嘴,
   必须是"全部可见角色",如
   `No visible character's lips move; every on-screen character keeps their lips completely closed.`);
3. 同一镜头内再补一句该声音的空间感来源
   (如 `the voice seems to come from everywhere through the loudspeakers`),
   把声音锚定到环境扩音通道,而非任何角色。

## 规则 4:画外音声源同步写进 overall_soundscape

- 每个包含画外音的镜头,在 `overall_soundscape` 中复述该声音为环境声的一部分
  (如 `the emcee's amplified voice booms through the hall speakers`),
  促使音轨建模把该声音路由到环境/扩音通道,而不是角色配音通道。

## 规则 5:严禁把画外音台词挂到任何可见主体名下

- 严禁出现 `<Subject N> says ... <d>画外音台词</d>` 的任何变体;
  严禁在 retention_analysis / summary 中暗示某个 Subject"说出"画外音台词
  (retention_analysis 本就禁止出现 `(Sx)`,画外音源同理只作为声源描述)。
- 画外音 `<d>` 块前后的可见角色动作描写,必须与 `<d>` 块拆成独立句子,
  避免模型把与 `<d>` 相邻的动作主语误当作说话人。

## 规则 6:中文台词语言纯洁性(禁止拉丁字母混入)

- `<d>[Chinese] …</d>` 中的台词是**中文念白原文**,必须逐字保持输入提示词里的中文写法,
  **严禁出现任何拉丁字母/拼音/英文音译**。
- 角色名在台词里必须保持**中文原文**:「苏」「林」「苏管家」「苏福」等,
  **不得**写成 `Su` / `Lin` / `Su Fu` 等英文或拼音形式——即使 subject_definitions
  里角色用了英文名(如 Su Fu、Lin Chen),**那是给视频模型的主体标注,与台词无关**。
- 台词里出现的称呼、地名、专有名词一律沿用输入提示词的中文原文,不做任何翻译或音译。
- 反面教材(2026-10-31 实测):把「苏管家,说话不必这么冲」写成 `<d>[Chinese] Su管家,说话不必这么冲</d>`
  ——「苏」被音译为 Su,导致台词与原文不符,且中文语音合成会把 Su 读成英文音,发音错乱。
- 正确写法:`<d>[Chinese] 苏管家,说话不必这么冲</d>`(「苏」保持中文)。

## 自检清单(输出前逐项确认)

- [ ] 画外音 `(Sx)` 编号 > 可见 Subject 最大编号?
- [ ] 画外音说话人描述中没有任何可视化属性(年龄/外貌/服装/站位)?
- [ ] 每个画外音 `<d>` 块都满足三重锚定(句式 + 全员闭嘴声明 + 空间感)?
- [ ] overall_soundscape 复述了画外音的扩音声源?
- [ ] 没有任何 `<Subject N>` 名下挂着画外音台词?
- [ ] 所有 `<d>[Chinese]` 块内的台词不含任何拉丁字母?角色名/称呼均为中文原文?
