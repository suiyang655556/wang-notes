# 搭档 (Dangdang)

一个微信样式的一对一聊天界面：主人和自己的 AI 助手聊天，能发文字、图片和文件。
绿气泡是主人，白气泡是助手，底部输入，点加号传图片/文件，长按消息可复制/删除。

**这是一个 Hatch Space 示例。** 它依赖 Hatch 平台提供的 `@hatch/space-sdk`
（server actions、`ctx.agent.spawnTask` 叫醒助手、`ctx.blobs` 存附件、
`ctx.inference` 看图、`ctx.viewer` 鉴权），**脱离 Hatch 不能独立运行**——
克隆下来没有 Hatch 运行时是跑不起来的，`@hatch/space-sdk` 也不在 npm 上。
在 Hatch 里把它放进 `~/workspace/ts-spaces/<slug>/`，用 Hatch 的构建流程发布。

## 它怎么工作

1. 主人发消息 → `sendMessage` 先把消息存进数据库（带客户端生成的 `clientId`，
   断线重发不会重复），再用 `ctx.agent.spawnTask` 叫醒助手，任务里带最近对话、
   附件说明和一个单次有效的回复暗号（token）。
2. 助手调用 `receiveReply`（带暗号）把回复写回聊天记录；重复调用会被去重。
   助手也能用 `sendAssistantMessage` 主动发消息。
3. 图片在发送时用 `ctx.inference` 看一遍，描述随任务给助手；原文件存在 blobs，
   任务里附磁盘路径。文本类文件附内容节选。
4. 只有主人（或主人的助手）能打开：访客看到的是锁定页，拿不到任何记录。

## 断线自愈

- **发件队列（outbox）**：消息先进本地队列再发送，断网自动退避重试，
  网络恢复 / 切回前台 / 窗口聚焦时立即续发；未发出的消息存 localStorage，
  刷新页面不丢（大附件只存内存）。打了一半的草稿也会保留。
- **幂等发送**：每次发送带同一个 `clientId`，响应丢了重发也不会出现两条。
- **先落库后处理**：消息先存下来再看图、再叫助手，中间断线消息也不会丢。
- **回复任务看门狗**：`listMessages` 发现回复任务死了、没启动或卡住超过
  6 分钟，会自动重新叫助手（有次数上限和间隔），不用手动点重发。
- **连接状态如实显示**：顶部状态和横幅会显示“连接断了，正在重连…”，
  并提供“立即重连”。

## 个性化配置

名字、头像文字在 `server/src/display-config.ts`（会打包进前端，只能放公开信息）；
说话风格和（可选的）主人背景在 `server/src/config.ts`（仅服务器可见，不下发前端）。
默认值是通用占位，不含任何个人信息；在你的私有副本里改这些值即可
（Hatch 的 action 代码不能读环境变量，所以配置就是这个文件）：

| 配置项 | 说明 | 默认 |
| --- | --- | --- |
| `userName` | 主人显示名 | `我` |
| `assistantName` | 助手显示名 | `助手` |
| `userAvatarText` | 主人头像文字 | `我` |
| `assistantAvatarText` | 助手头像文字 | `助` |
| `userBackground` | 主人背景（仅进助手提示词，不显示在界面） | 空（不注入） |
| `assistantStyle` | 助手说话风格指导 | 通用中文简短风格 |

填了个人信息的 `config.ts` 不要提交到公开仓库。

## 安全说明

- 访客锁定：非主人看不到记录、发不了消息；助手回复必须带单次有效的暗号，
  回复成功或任务启动失败后暗号即清除。
- 附件有 MIME 白名单（图片/PDF/文档/表格/压缩包/音频/视频/文本），
  HTML、SVG、可执行文件等一律拒绝；单文件上限 20MB。
- 非图片文件点开走下载（fetch 字节后以附件形式保存），不在页面里直接渲染；
  blob 本身由平台以 sandbox + nosniff 方式提供。
- **本仓库不包含任何聊天记录与密钥。** 真实数据在本地 `app.db` 和 `blobs/`
  里，已被 `.gitignore` 排除，绝不进仓库；`.env` 同样被排除。

## 目录

```
client/src/App.tsx      聊天界面（发件队列、重连、连接状态都在这里）
server/src/actions.ts   收发闭环、看门狗、附件处理
server/src/display-config.ts  显示名/头像 + 附件白名单（前端可见）
server/src/config.ts    提示词配置：背景、说话风格（仅服务器）
server/src/schema.ts    messages 表
drizzle/                数据库迁移
```

## License

MIT，见 [LICENSE](LICENSE)。
