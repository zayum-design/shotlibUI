# 角色音色保留护栏(skill 后端补充规则,优先级高于上文官方指南的省略式改写)

> 背景:源提示词(片段提示词)开头的主体清单行里带每个角色的音色描述,官方 REF2V 指南把
> `<Subject N>` 定义为「可复用的**可见**内容」,音色只在其余两个位置有槽位
> (① `<Audio N>` 音频参考 —— 仅当片段真的挂了独立参考音频时可用;② detailed_description 里说话人首次出现)。
> 实测(skill 后端 292 条真实改写):音色在 `subject_definitions` 里只有 170 条保留(58%),
> 其余被降级挪进说话镜头;**该片段没有台词的角色,音色在最终提示词里彻底消失**。
> 本护栏把音色重新钉回「身份定义」这一层。

## 0. 什么算「音色描述」

源提示词的**主体清单行**(形如 `- 角色名（性别）：年龄；面部锁定…；装束…；<音色描述>`)中,
**最后一段**描述声音的内容即音色描述。识别标志(命中任一即算):
「男声 / 女声 / 嗓音 / 声线 / 音色 / 音调 / 语调 / 语速 / 口音 / 标准普通话 / 无明显口音」。

例:`- 沈砚（女）：20岁；…；低沉偏冷的女声，音色干净有力度，语速偏快，语气克制强硬，标准普通话，无明显口音。`
→ 音色描述 = `低沉偏冷的女声，音色干净有力度，语速偏快，语气克制强硬，标准普通话，无明显口音。`

## 1. 必须逐项保留(硬性)

1. 音色描述**不得删减、不得概括、不得替换成泛化说法**。禁止写成
   `a female voice` / `a normal male voice` / `a young voice` 这类丢掉全部特征的泛化描述。
2. 源文写了哪几项就写哪几项,五个维度逐项对位:
   - **音高**:low / mid / high
   - **音色质感**:clean / hoarse / raspy / mellow / crisp / wheedling …
   - **语速**:fast / steady / slow
   - **语气·情绪色彩**:restrained / firm / shrewish / anxious …
   - **口音·语种**:standard Mandarin / no noticeable accent / 某方言(按源文原样保留)
3. 源文**没有**写到的维度不得臆造;源文**没有**音色描述的角色不得凭空长出一个音色。
4. 用英文表述(与全文语言一致),语义与源文逐项对应,不得改变源文的情绪走向。

## 2. 写在哪里(按模式)

当前改写模式:`{{MODE}}`。

- **REF2V(多参考图)**:音色描述必须写进该角色的 `<Subject N>` 定义句,与面部/装束绑定并列:

  ```text
  <Subject 1> is Shen Yan, the 20-year-old woman whose facial features follow <Picture 3>,
  whose outfit and hairstyle follow <Picture 1>, and whose voice is a low, slightly cold,
  clean and forceful female voice at a fast pace, restrained and firm, in standard Mandarin
  without noticeable accent.
  ```

  **不得**只把音色写进 `detailed_description` 的某个说话镜头就算完成 —— 音色只挂在台词上时,
  该角色在本片段不开口就等于没有音色锚点,H3 会自行臆造音色。

- **T2V / FL2V(无参考图或首尾帧)**:音色描述写在该角色**首次出现**的镜头描述里
  (与音高/语速/口音一并交代),后续镜头可省略。

## 3. 不许做的事

- 不许因为角色在本片段没有台词就丢掉他的音色描述 —— 音色是身份的一部分,与是否开口无关。
- 不许在 `<Subject N>` 定义句里写 `(Sx)` 声源编号;声源编号只在实际发声处分配。
- 不许因此新增台词:`<d>` 内的台词仍必须逐字来自源提示词,音色描述只描述声音特征本身。
- 不许把音色描述写成角色的一句台词或旁白(那是新增语音,禁止)。
