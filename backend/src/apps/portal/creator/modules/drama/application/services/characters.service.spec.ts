/**
 * characters.service.spec.ts — 角色画风链（2026-11-21 复审 M2/M3）
 *
 * 覆盖两条「判据写反/漏接」型缺陷：
 * - M3：`STYLE_TAIL_RE` 的贪婪尾部把「质感」之后的**外观事实**（痣/皱纹/疤痕）一起删掉
 *   ⇒ 角色外观被静默改写。修法：剥之前先判尾巴是否**纯风格描述**。
 * - M2：`styleHint`（step1 画风锚）没进**渲染方式判定** ⇒ 动漫项目「重新生成」回落写实模板
 *   （与首次生成两种画风）。
 */
import { CharactersService } from './characters.service';

/** 造一个只暴露纯函数方法的服务实例（不触发 Nest 注入） */
function makeService(): any {
  const svc = Object.create(CharactersService.prototype) as any;
  return svc;
}

