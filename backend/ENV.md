# 环境变量配置

## 服务配置
| 变量 | 说明 | 默认值 |
|------|------|--------|
| PORT | 后端监听端口 | 3000 |
| NODE_ENV | 运行模式: development/production | development |
| API_PREFIX | API路径前缀 | /api |

## 数据库配置
| 变量 | 说明 | 默认值 |
|------|------|--------|
| DB_HOST | 数据库主机 | localhost |
| DB_PORT | 数据库端口 | 5432 |
| DB_USERNAME | 数据库用户名 | - |
| DB_PASSWORD | 数据库密码 | - |
| DB_DATABASE | 数据库名 | shotlib_oss |
| DB_SYNCHRONIZE | 自动建表(开发建议true) | true |

## 会员体系
| 变量 | 说明 | 默认值 |
|------|------|--------|
| JWT_SECRET | JWT密钥(改后需重新登录) | - |
| JWT_EXPIRES_IN | 票据有效期(7d/12h/3600) | 7d |
| OSS_ADMIN_USERNAME | 超级管理员用户名 | admin |
| OSS_ADMIN_PASSWORD | 超级管理员密码 | - |

## 上传/存储
| 变量 | 说明 | 默认值 |
|------|------|--------|
| UPLOAD_MODE | 上传模式: local/oss | local |
| UPLOAD_OSS_PROVIDER | OSS提供商: aliyun/amazon | aliyun |
| OSS_REGION | OSS区域 | oss-cn-hangzhou |
| OSS_BUCKET | OSS存储桶 | - |
| OSS_ACCESS_KEY_ID | OSS访问密钥ID | - |
| OSS_ACCESS_KEY_SECRET | OSS访问密钥secret | - |
| OSS_ENDPOINT | OSS端点(留空走默认) | - |
| OSS_CUSTOM_DOMAIN | OSS自定义域名 | - |
| OSS_TRANSFER_SOURCE_ORIGINS | 导入转存允许的额外来源域名 | - |
| OSS_SQUARE_BUCKET | 广场专用OSS桶 | 回退OSS_BUCKET |
| OSS_SQUARE_ACCESS_KEY_ID | 广场专用AK | - |
| OSS_SQUARE_ACCESS_KEY_SECRET | 广场专用SK | - |
| OSS_SQUARE_CUSTOM_DOMAIN | 广场专用域名 | - |

## Redis队列
| 变量 | 说明 | 默认值 |
|------|------|--------|
| REDIS_ENABLED | 启用Bull队列 | false |
| REDIS_HOST | Redis主机 | localhost |
| REDIS_PORT | Redis端口 | 6379 |
| REDIS_PASSWORD | Redis密码 | - |
| REDIS_DB | Redis逻辑库编号 | 0 |

## AI供应商Key

### DeepSeek (文本生成)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| DEEPSEEK_API_KEY | DeepSeek API密钥 | - |

### Moonshot (Kimi 文本)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| MOONSHOT_API_KEY | Moonshot API密钥 | - |

### MiniMax (海螺视频/IR凭证)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| MINIMAX_API_KEY | MiniMax API密钥 | - |

### 火山引擎/豆包 (视频/图片/TTS)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| VOLCENGINE_API_KEY | 火山引擎API密钥 | - |
| VOLCENGINE_TTS_API_KEY | 火山引擎TTS密钥 | - |

### 阿里云百炼 (通义 图片)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| ALIYUN_DASHSCOPE_API_KEY | 阿里云API密钥 | - |

### Nano Banana (图片)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| NANO_BANANA_API_KEY | Nano Banana API密钥 | - |

### Suno (音乐/BGM)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| SUNO_API_KEY | Suno API密钥 | - |

### APIyi (聚合网关)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| APIYI_API_KEY | APIyi API密钥 | - |

### Sand AI (Magi 视频)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| SAND_API_KEY | Sand AI API密钥(platform.sand.ai) | - |

### oMLX (本地推理服务)
| 变量 | 说明 | 默认值 |
|------|------|--------|
| OMLX_BASE_URL | oMLX服务地址 | http://127.0.0.1:8000 |
| OMLX_API_KEY | oMLX API密钥 | - |

### 自建OpenAI兼容服务
| 变量 | 说明 | 默认值 |
|------|------|--------|
| SELFHOSTED_BASE_URL | 自建服务地址 | - |
| SELFHOSTED_API_KEY | 自建服务Token | - |

## ComfyUI
| 变量 | 说明 | 默认值 |
|------|------|--------|
| COMFYUI_BASE_URL | ComfyUI服务器地址 | http://127.0.0.1:8188 |
| CREATOR_EXTRA_MODEL_CONFIG_DIRS | 模型配置目录 | src/apps/.../comfyui |
| COMFYUI_IMAGE_POLL_TIMEOUT_MIN | 图片任务轮询超时(分钟) | 10 |

## ComfyUI H3 Context-IR
| 变量 | 说明 | 默认值 |
|------|------|--------|
| MINIMAXH3_IR_BACKEND | IR后端: official/skill/openh3 | official |
| MINIMAXH3_IR_CONCURRENCY | IR服务并发数 | 5 |
| MINIMAXH3_IR_OPENH3_URL | OpenH3 IR服务地址 | - |
| MINIMAXH3_IR_OPENH3_TOKEN | OpenH3 Token | - |
| MINIMAXH3_IR_OPENH3_MODE | OpenH3模式: direct/briefs | direct |
| MINIMAXH3_IR_SKILL_MODEL | Skill IR改写模型 | kimi-k3 |

## 角色设定图参考模式
| 变量 | 说明 | 默认值 |
|------|------|--------|
| CHARACTER_SHEET_REF | 角色设定图开关(true/1/on)：开启后剧本分解新生成的多视图/形象照为「头像+四格表情+三视图」设定图，全能参考对该类图只提交 1 张(免交头像)；旧图/上传图仍走「头像+形象照」旧方式。前端经 GET /api/creator/character/sheet-ref-enabled 运行时读取，改后重启后端即生效(前端无需重新构建) | false |

## 日志
| 变量 | 说明 | 默认值 |
|------|------|--------|
| LOG_LEVEL | 日志级别 | info |
| LOG_DIR | 日志目录 | logs |

## 其他
| 变量 | 说明 | 默认值 |
|------|------|--------|
| CORS_ALLOWED_ORIGINS | 跨域白名单(逗号分隔) | - |

## 加载优先级

- **development**: `.env.development` > `.env`
- **production**: `.env` (唯一读取)

## 使用说明

1. 复制示例文件: `cp .env.example .env`
2. 按需修改配置项
3. 重启后端使配置生效