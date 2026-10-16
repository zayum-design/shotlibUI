# 统一上传系统

## 概述

Creator 平台统一上传入口，根据 env 配置决定上传到本地存储或 OSS。

```
File → FormData POST → /api/creator/upload → 返回完整 URL → 前端直接展示
```

## Env 配置

```env
# 上传模式: local(存 backend/uploads/) 或 oss(上传到 OSS)
UPLOAD_MODE=local

# 默认 OSS 服务商，仅 UPLOAD_MODE=oss 时生效 (aliyun | amazon)
UPLOAD_OSS_PROVIDER=aliyun

# 上传文件访问基 URL
# 开发环境留空 → 返回相对路径 /uploads/... → Vite 代理到后端
# 生产环境设为 https://api.shotlib.com → 返回绝对 URL 供前端直接访问
UPLOAD_BASE_URL=
```

## 上传目录结构

```
uploads/{uid}/
├── drama/
│   ├── portrait/
│   ├── avatar/
│   ├── fullbody/
│   ├── scene/
│   └── ...
├── music/
├── mtv/
├── advertisement/
├── novel/
└── workspace/
```

目录结构与 `backend/src/apps/portal/creator/modules/` 保持一致，文件归属到上传用户的 uid 下。

## API 接口

### POST /api/creator/upload

**请求：** multipart/form-data

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file` | File | 是 | 上传的文件 |
| `module` | string | 是 | 模块名：drama / music / mtv / advertisement / novel / workspace |
| `category` | string | 否 | 子分类，如 portrait / avatar / scene / audio，默认 `default` |

**响应：**

```json
{
  "code": 200,
  "data": {
    "success": true,
    "data": {
      "url": "/uploads/123/drama/portrait/1715000000-a1b2c3d4.png",
      "filename": "1715000000-a1b2c3d4.png"
    }
  }
}
```

- `local` 模式：`url` 为相对路径 `/uploads/{uid}/{module}/{category}/{filename}`，由 `main.ts` 静态文件服务提供
- `oss` 模式：`url` 为完整的 OSS 公网 URL

### curl 示例

```bash
curl -X POST http://localhost:3000/api/creator/upload \
  -H "Authorization: Bearer <token>" \
  -F "file=@photo.png" \
  -F "module=drama" \
  -F "category=portrait"
```

## 前端使用

```typescript
import { uploadFile } from '@/shared/utils/upload';

// 单文件上传
const result = await uploadFile(file, 'drama', 'portrait');
console.log(result.url); // 可直接用于 <img src>

// 批量上传
import { uploadFiles } from '@/shared/utils/upload';
const results = await uploadFiles(files, 'drama', 'portrait');
```

## 与 cloud-sync 的区别

| | 统一上传 | cloud-sync |
|------|----------|------------|
| 用途 | 用户直接上传文件 | 工作流数据同步到云端 |
| 方式 | FormData multipart | JSON POST |
| 触发 | 选择文件即上传 | 手动触发同步 |
| 返回 | 文件 URL | URL 映射表 |
| 存储 | `uploads/{uid}/` 或 OSS | `workspace/data/` |
