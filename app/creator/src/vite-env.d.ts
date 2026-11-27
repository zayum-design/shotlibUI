/// <reference types="vite/client" />

// 说明：本文件必须保持「全局脚本」形态（无顶层 import/export），
// 否则 interface 合并会被作用域限定为模块而失效。
// 注意：不要在此处声明 `declare module "*.json"`——
// tsconfig 的 moduleResolution= bundler 默认开启 resolveJsonModule，
// 通配声明会遮蔽 TS 内置的 JSON 模块类型，给日后首次 import JSON 埋雷。

interface ImportMetaEnv {
  /**
   * OSS 自定义域名（对外访问用；留空则使用默认域名）
   * 必须与后端 OSS_CUSTOM_DOMAIN 保持一致，否则前端无法识别「已在云端」的素材，
   * 会导致每次保存都把全部素材重新上传一遍
   */
  readonly VITE_OSS_CUSTOM_DOMAIN?: string
  /**
   * IR 服务并发数（2026-11-23）：批量 IR 预热的「在途任务数」上限，默认 5。
   * 超出的片段在前端排队，等前面的 IR 结算后再提交（不再一次性全部提交）。
   * ⚠️ 后端 MINIMAXH3_IR_CONCURRENCY 是**硬上限**（全后端生效），前端这层只是提前排队、
   * 减少请求风暴与面板噪音；两者应保持一致（不一致时以服务端为准）。
   */
  readonly VITE_IR_CONCURRENCY?: string
}
