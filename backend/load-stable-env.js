/**
 * build-stable.sh 专用 env 预加载器
 *
 * 稳定版后端需要读自己的 backend/.env.stable,但 @nestjs/config 的文件选择
 * 由 NODE_ENV 硬编码(生产分支固定读 .env),改后端代码会破坏 build.sh。
 * 利用 dotenv 的 override 语义:本文件先把 .env.stable 注入 process.env,
 * 之后 nest 再读 .env 时,已存在的 key 不会被覆盖——稳定版拿到 .env.stable 的
 * 完整配置,仅当 .env.stable 缺 key 时才兜底取 .env。
 *
 * 通过 node -r 在启动主程序前加载:
 *   node -r ./load-stable-env.js dist-stable/src/main.js
 */
require('dotenv').config({
  path: require('path').join(__dirname, '.env.stable'),
  override: true,
});
