# direct 语义一致性护栏(仅 openh3 direct,优先级高于上文指南及示例)

## 1. Subject 与 speaker 是两套编号

- `<Subject N>` 只在 `subject_definitions` 中按可见实体定义,环境也占编号;不得在正文中按发言顺序重新编号。
- `(Sx)` 只标识实际声源,与 `<Subject N>` 没有数学对应关系。普通可见角色按首次实际发声顺序使用 S1、S2、S3……,同一角色跨镜头复用;不说话时不提前分配 `(Sx)`。
- 独立画外音继续服从上方项目护栏:有 N 个 Subject 时从 `(S{N+1})` 起编号,不得绑定任何可见 Subject。
- 人物首次具名出现写 `<Subject N>, Name`;人物说话写 `<Subject N> (Sx), Name`。后续可以只写 `<Subject N>`;只要写角色名字,就必须让正确的 `<Subject N>` 与名字紧邻同现。
- 禁止把人物名字绑定到环境 Subject,禁止只写 `Name (Sx)` 而漏掉视觉 Subject。

正确示例(4 个 Subject,S1 为环境):荷一官写 `<Subject 2> (S1), He Yiguan`,苏一福写 `<Subject 4> (S2), Su Yifu`,林一宸写 `<Subject 3> (S3), Lin Yichen`;独立“请开牌”画外音写 `an unseen dealer voice (S5) announces in an off-screen voiceover`,并满足上方全员闭嘴与声源规则。

## 2. 每个 Shot 保留具体表演,不是只保留风格名词

- 保留原文每个分镜的动作对象、微表情起止变化、手势与重心弧线、呼吸和情绪余韵,不得压缩成剧情摘要。
- 对手台词推进时,明确听者及旁观者的皱眉、移开视线、抿嘴、喉结滚动等反应及其变化;旁观者不得只是静止剪影。
- 源文要求情景喜剧/sitcom 时,必须把肢体幽默、滑稽动作、巧妙巧合或视觉笑料落实为镜头内可见动作与反应,不得只在开头或结尾写 sitcom/humorous 标签。
- 通用表演要求要转化为当前角色的具体行为;不相关的示例(例如受伤)不得机械添加到剧情。

## 3. 源提示词是风格与视觉事实的唯一事实源

- 人物、时代、场景、剧情、画风、布光、色彩饱和度均服从用户原文。上方官方完整示例只供字段和标签格式参考,严禁复制其中的人物、场景、cinematic/sitcom 风格、soft lighting 或 desaturated palette。
- 源文明确高饱和时不得把全局色调写成 desaturated/low-saturation;同一段全局色彩描述不得自相矛盾。
- 翻牌、掀牌或准备开牌不等于牌面点数已经可见。源分镜要求“点数未露/牌面不可辨认”时,结束帧仍不得显示数字、点数、花色或可辨认牌面,不得新增提前开牌结果。
