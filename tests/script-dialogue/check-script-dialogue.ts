/**
 * 剧本对白解析 纯函数验证脚本(2026-11-16)
 *
 * 覆盖 app/creator/src/modules/create/drama/workflow/utils/scriptDialogueUtils.ts:
 *   - 标准格式（一行一句 + 直角引号）必须**零回归**
 *   - 模型不守格式时的兜底：一行多句（裸台词 / 带引号）必须能切出多句
 *   - 不得把场景形象照行、人物关系行、纯动作描写误切成台词
 *
 * 用法(仓库根目录,node 22+ 原生 TS 类型擦除运行;前端包是 ESM("type":"module"),
 *       故 import 必须带 .ts 扩展名):
 *   node --experimental-strip-types --experimental-detect-module --no-warnings \
 *     tests/script-dialogue/check-script-dialogue.ts
 */
import { parseScriptDialogues } from '../../app/creator/src/modules/create/drama/workflow/utils/scriptDialogueUtils.ts';

let pass = 0;
let fail = 0;

function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}\n      实际: ${a}\n      期望: ${e}`);
  }
}

function ok(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

const RELATIONS = `# 人物关系
- 主要角色：
  - 野花香：女，45，摆摊摊主，泼辣
  - 相思豆：女，30，眼里有活
- 角色关系：
  - 野花香 —[街坊]→ 相思豆：互相帮衬
`;

console.log('\n[1] 标准格式（一行一句 + 直角引号）—— 必须零回归');
{
  const script = `${RELATIONS}
# 剧本正文
【片段节拍1】野花香在门口来回踱步。
野花香：「不来好说，我把他承认书发广场舞群。」
相思豆：「野姐，韩大炮今天真会来？」`;
  const { dialogues } = parseScriptDialogues(script);
  eq('切出 2 句', dialogues.length, 2);
  eq('第 1 句内容', dialogues[0]?.text, '不来好说，我把他承认书发广场舞群。');
  eq('第 2 句说话人', dialogues[1]?.name, '相思豆');
}

console.log('\n[2] 一行多句 · 裸台词（模型不守格式的实测形态）');
{
  const script = `${RELATIONS}
# 剧本正文
【片段节拍1】野花香在门口来回踱步。相思豆：野姐，韩大炮今天真会来？野花香：不来好说，我把他承认书发广场舞群。`;
  const { dialogues } = parseScriptDialogues(script);
  ok('切出 2 句（不丢台词）', dialogues.length === 2, JSON.stringify(dialogues));
  eq('第 1 句说话人', dialogues[0]?.name, '相思豆');
  ok('第 1 句含台词', (dialogues[0]?.text || '').includes('韩大炮'), dialogues[0]?.text);
  eq('第 2 句说话人', dialogues[1]?.name, '野花香');
}

console.log('\n[3] 一行多句 · 带引号');
{
  const script = `${RELATIONS}
# 剧本正文
【片段节拍1】相思豆：「野姐，韩大炮今天真会来？」野花香：「不来好说。」`;
  const { dialogues } = parseScriptDialogues(script);
  ok('切出 2 句', dialogues.length === 2, JSON.stringify(dialogues));
  eq('第 1 句内容', dialogues[0]?.text, '野姐，韩大炮今天真会来？');
  eq('第 2 句内容', dialogues[1]?.text, '不来好说。');
}

console.log('\n[4] 不得误切（非对白行）');
{
  const script = `${RELATIONS}
# 剧本正文
### 场 1：巷口
- 深夜
- 场景形象照：
  - 野花香：「野花香 - 摊主照」——灰布围裙，油渍斑斑
【片段节拍1】野花香在门口来回踱步，鞋底一下下蹭着地砖。
【片段节拍2】相思豆：「野姐，韩大炮今天真会来？」`;
  const { dialogues } = parseScriptDialogues(script);
  eq('只切出 1 句（形象照行/动作行不算台词）', dialogues.length, 1);
  eq('说话人正确', dialogues[0]?.name, '相思豆');
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败\n`);
if (fail > 0) process.exit(1);
