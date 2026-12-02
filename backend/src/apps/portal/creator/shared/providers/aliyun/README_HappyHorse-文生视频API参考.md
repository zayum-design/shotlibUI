> 来源：https://help.aliyun.com/zh/model-studio/happyhorse-text-to-video-api-reference
> 抓取日期：2026-11-27（阿里云百炼官网最新快照）

更新时间：
复制 MD 格式 产品详情
我的收藏
HappyHorse 文生视频模型，输入文本提示词生成物理真实、运动流畅的视频内容。
适用范围
为确保调用成功，请务必保证模型、endpoint URL 和 API Key 均属于 同一地域 。跨地域调用将会失败。
选择模型 ：确认模型所属的地域。
选择 URL ：选择对应的地域 Endpoint URL，支持 HTTP URL。
配置 API Key ：获取该地域的 API Key ，再 配置 API Key 到环境变量 。
说明 本文的示例代码适用于 华北 2（北京）地域 。
重要 阿里云百炼为华北 2（北京）、新加坡地域推出了业务空间专属域名， 能够为推理请求提供卓越的性能和更高的稳定性 ，建议迁移至新域名：
华北 2（北京）地域：从 https://dashscope.aliyuncs.com 迁移至 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com
新加坡地域：从 https://dashscope-intl.aliyuncs.com 迁移至 https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com
其中 {WorkspaceId} 为您的业务空间 ID，可在阿里云百炼控制台的 业务空间详情 页面查看。现有域名仍可正常使用。
HTTP 调用
文生视频任务耗时较长（通常为 1-5 分钟），API 采用异步调用的方式。整个流程包含  "创建任务 -> 轮询获取"  两个核心步骤，具体如下：
步骤 1：创建任务获取任务 ID
华北 2（北京）
POST https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis
新加坡
POST https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis
美国（弗吉尼亚）
POST https://{WorkspaceId}.us-east-1.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis
德国（法兰克福）
POST https://{WorkspaceId}.eu-central-1.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis
日本（东京）
POST https://{WorkspaceId}.ap-northeast-1.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis
调用时请将 {WorkspaceId} 替换为真实的 业务空间 ID 。
说明
创建成功后，使用接口返回的 task_id 查询结果，task_id 有效期为 24 小时。 请勿重复创建任务 ，轮询获取即可。
新手指引请参见 Postman 。
请求参数
Content-Type string （必选）
请求内容类型。此参数必须设置为 application/json 。
Authorization string （必选）
请求身份认证。接口使用阿里云百炼 API Key 进行身份认证。示例值：Bearer sk-xxxx。
X-DashScope-Async string （必选）
异步处理配置参数。HTTP 请求只支持异步， 必须设置为 enable 。
重要 缺少此请求头将报错：“current user api does not support synchronous calls”。
请求体（Request Body）
model string （必选）
模型名称。
可选值：
happyhorse-1.1-t2v
happyhorse-1.0-t2v
input object （必选）
模型的输入信息。
属性
prompt string （必选）
文本提示词，用于描述期望生成的视频内容。
支持任何语言输入，长度不超过 5000 个非中文字符或 2500 个中文字符，超过部分将自动截断。
parameters object （可选）
视频处理参数，如设置视频分辨率、设置视频时长等。
属性
resolution string （可选）
指定生成视频的分辨率档位。
可选值：
480P
720P
1080P ：默认值。
ratio string （可选）
指定生成视频的宽高比。
可选值：
16:9 ：默认值。
9:16
1:1
4:3
3:4
4:5
5:4
9:21
21:9
duration integer （可选）
指定生成视频的时长，单位为秒。
取值为[3, 15]之间的整数。默认值为 5 。
watermark boolean （可选）
是否在生成的视频上添加水印标识。水印位于视频右下角，文案固定为“Happy Horse”。
true ：默认值，添加水印。
false ：不添加水印。
seed integer （可选）
随机数种子，取值范围为 [0, 2147483647] 。
未指定时，系统自动生成随机种子。若需提升生成结果的可复现性，建议固定 seed 值。
请注意，由于模型生成具有概率性，即使使用相同 seed，也不能保证每次生成结果完全一致。
文生视频
# 以下为华北 2（北京）地域的 URL，调用时请将 {WorkspaceId} 替换为真实的业务空间 ID，各地域的 URL 不同。
curl --location 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis' \
-H 'X-DashScope-Async: enable' \
-H "Authorization: Bearer $DASHSCOPE_API_KEY" \
-H 'Content-Type: application/json' \
-d '{
"model": "happyhorse-1.1-t2v",
"input": {
"prompt": "一座由硬纸板和瓶盖搭建的微型城市，在夜晚焕发出生机。一列硬纸板火车缓缓驶过，小灯点缀其间，照亮前路。"
},
"parameters": {
"resolution": "720P",
"ratio": "16:9",
"duration": 5
}
}'
响应参数
output object
任务输出信息。
属性
task_id string
任务 ID。查询有效期 24 小时。
task_status string
任务状态。
枚举值
PENDING：任务排队中
RUNNING：任务处理中
SUCCEEDED：任务执行成功
FAILED：任务执行失败
CANCELED：任务已取消
UNKNOWN：任务不存在或状态未知
request_id string
请求唯一标识。可用于请求明细溯源和问题排查。
code string
请求失败的错误码。请求成功时不会返回此参数，详情请参见 错误码 。
message string
请求失败的详细信息。请求成功时不会返回此参数，详情请参见 错误码 。
成功响应
请保存 task_id，用于查询任务状态与结果。
{
"output": {
"task_status": "PENDING",
"task_id": "0385dc79-5ff8-4d82-bcb6-xxxxxx"
},
"request_id": "4909100c-7b5a-9f92-bfe5-xxxxxx"
}
异常响应
创建任务失败，请参见 错误码 进行解决。
{
"code": "InvalidApiKey",
"message": "No API-key provided.",
"request_id": "7438d53d-6eb8-4596-8835-xxxxxx"
}
步骤 2：根据任务 ID 查询结果
华北 2（北京）
GET https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/tasks/{task_id}
新加坡
GET https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/api/v1/tasks/{task_id}
美国（弗吉尼亚）
GET https://{WorkspaceId}.us-east-1.maas.aliyuncs.com/api/v1/tasks/{task_id}
德国（法兰克福）
GET https://{WorkspaceId}.eu-central-1.maas.aliyuncs.com/api/v1/tasks/{task_id}
日本（东京）
GET https://{WorkspaceId}.ap-northeast-1.maas.aliyuncs.com/api/v1/tasks/{task_id}
说明
轮询建议 ：视频生成过程约需数分钟，建议采用 轮询 机制，并设置合理的查询间隔（如 15 秒）来获取结果。
任务状态流转 ：PENDING（排队中）→ RUNNING（处理中）→ SUCCEEDED（成功）/ FAILED（失败）。
结果链接 ：任务成功后返回视频链接，有效期为 24 小时 。建议在获取链接后立即下载并转存至永久存储（如 阿里云 OSS ）。
task_id 有效期 ： 24 小时 ，超时后将无法查询结果，接口将返回任务状态为 UNKNOWN 。
RPS 限制 ：查询接口默认 RPS 为 20。如需更高频查询或事件通知，建议 配置异步任务回调 。
更多操作 ：如需批量查询、取消任务等操作，请参见 管理异步任务 。
请求参数
请求头（Headers）
Authorization string （必选）
请求身份认证。接口使用阿里云百炼 API Key 进行身份认证。示例值：Bearer sk-xxxx。
URL 路径参数（Path parameters）
task_id string （必选）
任务 ID。
查询任务结果
将 {task_id} 完整替换为上一步接口返回的 task_id 的值。 task_id 查询有效期为 24 小时，并请将 {WorkspaceId} 替换为真实的 业务空间 ID 。
curl -X GET https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/tasks/{task_id} \
--header "Authorization: Bearer $DASHSCOPE_API_KEY"
响应参数
output object
任务输出信息。
属性
task_id string
任务 ID。查询有效期 24 小时。
task_status string
任务状态。
枚举值
PENDING：任务排队中
RUNNING：任务处理中
SUCCEEDED：任务执行成功
FAILED：任务执行失败
CANCELED：任务已取消
UNKNOWN：任务不存在或状态未知
轮询过程中的状态流转：
PENDING（排队中） → RUNNING（处理中）→ SUCCEEDED（成功）/ FAILED（失败）。
初次查询状态通常为 PENDING（排队中）或 RUNNING（处理中）。
当状态变为 SUCCEEDED 时，响应中将包含生成的视频 URL。
若状态为 FAILED，请检查错误信息并重试。
若状态为 CANCELED，表示任务已取消，如需继续请重新提交任务。
若状态为 UNKNOWN，表示任务不存在或状态未知，可能在 task_id 不存在或超过 24 小时有效期后出现。
submit_time string
任务提交时间。格式为 YYYY-MM-DD HH:mm:ss.SSS。
scheduled_time string
任务执行时间。格式为 YYYY-MM-DD HH:mm:ss.SSS。
end_time string
任务完成时间。格式为 YYYY-MM-DD HH:mm:ss.SSS。
video_url string
视频 URL。仅在 task_status 为 SUCCEEDED 时返回。
链接有效期 24 小时，可通过此 URL 下载视频。视频格式为 MP4（H.264 编码）。
orig_prompt   string
原始输入的 prompt，对应请求参数 prompt 。
code string
请求失败的错误码。请求成功时不会返回此参数，详情请参见 错误码 。
message string
请求失败的详细信息。请求成功时不会返回此参数，详情请参见 错误码 。
usage object
输出信息统计，只对成功的结果计数。
属性
input_video_duration   integer
输入的视频的时长，单位秒。
output_video_duration   integer
输出视频的时长，单位秒。
duration   integer
总的视频时长，用于计费。
SR integer
输出视频的分辨率档位。
ratio string
输出视频的宽高比。
video_count integer
输出视频的数量。固定为 1。
request_id string
请求唯一标识。可用于请求明细溯源和问题排查。
任务执行成功
视频 URL 仅保留 24 小时，超时后会被自动清除，请及时保存生成的视频。
{
"request_id": "99243b47-ec5f-9413-9993-xxxxxx",
"output": {
"task_id": "4673458e-28be-4a05-bf2a-xxxxxx",
"task_status": "SUCCEEDED",
"submit_time": "2026-04-20 17:55:17.075",
"scheduled_time": "2026-04-20 17:55:17.129",
"end_time": "2026-04-20 17:56:36.658",
"orig_prompt": "一座由硬纸板和瓶盖搭建的微型城市，在夜晚焕发出生机。一列硬纸板火车缓缓驶过，小灯点缀其间，照亮前路。",
"video_url": "https://dashscope-result.oss-cn-beijing.aliyuncs.com/xxx.mp4?Expires=xxx"
},
"usage": {
"duration": 5,
"input_video_duration": 0,
"output_video_duration": 5,
"video_count": 1,
"SR": 720,
"ratio": "16:9"
}
}
任务执行失败
若任务执行失败，task_status 将置为 FAILED，并提供错误码和信息。请参见 错误码 进行解决。
{
"request_id": "e5d70b02-ebd3-98ce-9fe8-759d7d7b107d",
"output": {
"task_id": "86ecf553-d340-4e21-af6e-a0c6a421c010",
"task_status": "FAILED",
"code": "InvalidParameter",
"message": "The parameter is invalid."
}
}
任务查询过期
task_id 查询有效期为 24 小时，超时后将无法查询，返回以下报错信息。
{
"request_id": "a4de7c32-7057-9f82-8581-xxxxxx",
"output": {
"task_id": "502a00b1-19d9-4839-a82f-xxxxxx",
"task_status": "UNKNOWN"
}
}
错误码
如果模型调用失败并返回报错信息，请参见 错误码 进行解决。
上一篇：HappyHorse 下一篇：HappyHorse-图生视频-基于首帧
该文章对您有帮助吗？
反馈
为什么选择阿里云
什么是云计算 全球基础设施 技术领先 稳定可靠 安全合规 分析师报告
大模型
大模型服务平台 千问大模型 模型市场
产品和定价
全部产品 免费试用 产品动态 产品定价 配置报价器 云上成本管理
技术内容
技术解决方案 帮助文档 开发者社区 天池大赛 阿里云认证
权益
免费试用 解决方案免费试用 高校计划 推荐返现计划
服务
基础服务 企业增值服务 迁云服务 官网公告 健康看板 信任中心
关注阿里云
关注阿里云公众号或下载阿里云APP，关注云资讯，随时随地运维管控云服务
联系我们：4008013260
法律声明 Cookies 政策 廉正举报 安全举报 联系我们 加入我们
友情链接
阿里巴巴集团 淘宝网 千问AI平台 千问办公 天猫 全球速卖通 阿里巴巴国际交易市场 1688 阿里妈妈 飞猪 阿里云计算 万网 高德 UC 友盟 优酷 钉钉 支付宝 达摩院 淘宝海外 阿里云盘
© 2009-现在 Aliyun.com 版权所有 增值电信业务经营许可证： 浙B2-20080101 域名注册服务机构许可： 浙D3-20210002
浙公网安备 33010602009975号
