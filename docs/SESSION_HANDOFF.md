# 全局会话交接备忘录 (SESSION_HANDOFF.md)

本文档是系统**唯一的跨会话开发状态与上下文交接中枢**。用于在新会话启动（`session-bootstrap`）时秒级还原上下文，以及在会话收尾（`git-commit-suggestion`）时固化阶段成果。

---

## 📌 当前进行中任务基准 (Active Context)
- **当前核心主线**：TCP 隧道发布/订阅统一重构、居中双 Tab 布局重构与交互精修、系统设置管理密码保护、服务端聊天记录持久化分页与在线节点人员列表
- **当前版本基准**：`3.0.23`
- **当前分支状态**：`main`

---

## 🎯 核心业务与功能最新里程碑 (Core Feature Baseline)
> **说明**：记录最近一次核心业务功能演进的物理提交与资产清单，供新会话启动时 100% 无损还原业务上下文。辅助性的文档/工作流变更不得覆写此处内容。

### [阶段性演进：统一工作区 npm 运维命令并落地单进程同端口 Vite HMR 开发模式 (v3.0.23)]
- **改造概述**：
  - **单进程内嵌 Vite HMR 中间件（[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)、[index.js](file:///e:/nodejs/serialSync/src/server/index.js)）**：`ApiServer` 支持 `{ devMode }` 选项，`upgrade` 事件放行 `vite-hmr` 协议，`async start()` 在开发态通过 `createRequire` 加载 `src/web` 的 `vite` 并以 `middlewareMode` + 复用 `this.server` 的 HMR 挂载，与生产共用同一 `server.port`（默认 `3003`）；新增 `async stop()` 与统一 `SIGINT`/`SIGTERM` 优雅退出链路，确保 `nodemon` 热重启时串口、Vite 与端口干净释放。
  - **修复根目录启动下 Tailwind / PostCSS 路径解析（[postcss.config.js](file:///e:/nodejs/serialSync/src/web/postcss.config.js)、[tailwind.config.js](file:///e:/nodejs/serialSync/src/web/tailwind.config.js)）**：改用 `fileURLToPath(import.meta.url)` 绝对路径定位 `tailwind.config.js` 与 `content` 扫描范围（`/` 归一化兼容 Windows glob）。
  - **统一 npm 运维命令与文档（[package.json](file:///e:/nodejs/serialSync/package.json)、[README.md](file:///e:/nodejs/serialSync/README.md)）**：`dev` 改为 `nodemon --watch src --ignore src/web --delay 500ms src/server/index.js --dev`，`start` 改为 `node src/server/index.js --production`，补齐 `pm2:start` / `pm2:restart` / `pm2:stop` / `pm2:delete` / `pm2:logs`，移除旧 `prod` / `deploy` / `app` 命令并同步更新 `README.md`。

### [阶段性修复与增强：聊天区文件拉取支持立即停止释放带宽、断点续传与同名缓存防误命中 (v3.0.22)]
- **改造概述**：
  - **调度器队列丢弃与即时释放带宽（[PacketScheduler.js](file:///e:/nodejs/serialSync/src/core/transport/PacketScheduler.js)、[FileTransferService.js](file:///e:/nodejs/serialSync/src/core/services/FileTransferService.js)）**：`PacketScheduler` 新增 `drop(predicate)` 清理各优先级队列中待发帧；`FileTransferService.cancel()` 仅在实际命中会话时返回 `true` 并触发 `cancelled`，取消发送时同步丢弃队列内对应 `FILE_CHUNK (0x22)` 帧。
  - **中继拉取全状态停止、断点续传与缓存防误命中（[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js)）**：新增 `cancelPull(fileId)` 覆盖 `locating` / `downloading` / `downloading_lan` 状态，销毁定时器/文件句柄/HTTP 流、保留 `.part` 并调用 `scheduler.drop()` 清除待发 `FILE_CHUNK_REQ` / `FILE_RELAY_REQ` 请求帧；`_failAllSubscribers()` 统一清理句柄且仅在 MD5 校验失败时传 `{ removePart: true }` 删旧缓存；跨网分块拉取支持 `.part` 续传并修正增量速率计算，LAN HTTP 下载支持 `Range` 续传（`206`/`200`/`416`）与取消回调守卫；`_findLocalFile()` 对 MD5 格式 `fileId` 跳过按文件名回退查找 `received/`，避免同名异内容旧文件误命中。
  - **事件接线与错误透传（[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)）**：`AppController` 转发 `relay_pull_cancelled` 为 `cancelled` 且 `cancelFileTransfer()` 优先调度 `relayService.cancelPull()`；`ApiServer` 广播 `error` 时保留 `fileId`。
  - **前端气泡交互精简（[WebSocketService.jsx](file:///e:/nodejs/serialSync/src/web/src/services/WebSocketService.jsx)、[FileBubble.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/FileBubble.jsx)）**：收到 `resetToAvailable` 取消事件后将气泡重置回 `relay_available`；移除暂停/恢复按钮，在 `pulling` / `receiving` / `sending` 状态统一保留停止按钮，并在 `relay_available` 及 `!isLocal && status === 'failed'` 时显示「拉取文件 / 重新拉取」。

### [阶段性增强：API 服务列表按目标主机 IP 分组与节点 IP 展示 (v3.0.21)]
- **改造概述**：
  - **服务元数据补齐 `nodeIp` 与 `targetHost`（[HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)、[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)）**：新增 `_resolveServiceTargetHost()` 解析 HTTP/TCP 服务目标主机（回环与 `0.0.0.0` 自动归一为 `nodeIp`）；在 `getLocalServicesMeta()`、`handleServiceQuery()` 与 `broadcastLocalServices()` 中附带 `nodeIp` 与 `targetHost` 并兼容接收旧节点报文；`AppController` 在 `localIpChanged` 时自动重播本地服务列表。
  - **前端按 IP 分组与自动省略冗余嵌套（[ServiceManager.jsx](file:///e:/nodejs/serialSync/src/web/src/features/api-forwarder/ServiceManager.jsx)）**：抽取 `renderLocalServiceCard` 与 `renderRemoteServiceCard`；本地服务按 `targetHost` 分组（单 IP 直接平铺省略外框，多 IP 可折叠并标示「本机」）；远程服务一级节点组头展示 `nodeIp` 徽章，组内按 `targetHost` 二级分组（单 IP 且等于 `nodeIp` 时省略嵌套，多 IP 或代理其他内网主机时可折叠并标示「节点本机」）。

### [阶段性增强：统一本机局域网 IP 解析、在线节点回环 IP 转换与设置弹窗手动指定 (v3.0.20)]
- **改造概述**：
  - **公共局域网 IP 探测与手动覆盖（[osUtils.js](file:///e:/nodejs/serialSync/src/utils/osUtils.js)、[HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)、[default.json.example](file:///e:/nodejs/serialSync/config/default.json.example)）**：将物理局域网 IPv4 探测逻辑抽离为 `detectLocalLanIp()`（进程级缓存，过滤虚拟网卡与 `169.254.*`），新增 `setConfiguredLocalIp(ip)` 与 `getLocalLanIp()`（优先使用 `identity.localIp`，留空回退自动探测）；`HttpProxyService` 复用公共方法并移除重复实现及多余 `os` 导入；配置模板 `identity` 补充 `"localIp": ""`。
  - **在线节点回环 IP 转换与热更新（[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)）**：`AppController` 启动加载及保存热更新 `identity.localIp`，生效 IP 变化时广播 `local_ip_changed` 并在 `getStatus()` 暴露 `detectedLocalIp`；`ApiServer` 新增 `_resolveClientIpInfo(req)` 记录 WS 连接 `isLoopback` 标记，回环连接自动映射为当前生效局域网 IP，`presence_update` 动态读取 `ws._clientMeta.ip` 并监听 `local_ip_changed` 即时刷新 `client_identity` 与全网在线节点列表。
  - **设置弹窗手动配置入口（[SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx)）**：在「节点身份标识」区块新增「本机局域网 IP (Local IP)」输入框（显示当前自动探测值、支持留空自动探测与保存前 IPv4 格式校验）。

### [阶段性优化：打通 ARQ 流量优先级背压调度、防饥饿与多跳优先级透传 (v3.0.18)]
- **改造概述**：
  - **ARQ 窗口背压回传（[ReliableLink.js](file:///e:/nodejs/serialSync/src/core/transport/ReliableLink.js)、[SerialBridge.js](file:///e:/nodejs/serialSync/src/core/transport/SerialBridge.js)）**：`ReliableLink` 新增 `canSend()`（计入 `sendWindow` 与 `txQueue` 中未入窗帧），并在 ACK 释放、最大重试释放及 `reset()` 时触发 `'window_available'`；`SerialBridge` 据此向 `PacketScheduler` 回传 `'pause'` / `'resume'`，真正激活 ARQ 模式下的四级优先级排队。
  - **防饥饿调度（[PacketScheduler.js](file:///e:/nodejs/serialSync/src/core/transport/PacketScheduler.js)）**：`P0` 心跳保持绝对优先；`P1` 连续出队达 `MAX_HIGH_STREAK`（6 帧）且低优队列非空时保底放行 1 帧 `P2`/`P3` 并重置计数。
  - **多跳优先级透传（[RoutePacket.js](file:///e:/nodejs/serialSync/src/core/router/RoutePacket.js)、[RouteEngine.js](file:///e:/nodejs/serialSync/src/core/router/RouteEngine.js)）**：利用 `RoutePacket` 现有 1 字节 `flags` 预留位编码优先级（`bit1` 标记存在、`bit2..3` 存 0–3，报文长度零变化、兼容旧节点）并同步 JSON 序列化；`RouteEngine.handleIncomingPacket()` 转发时透传 `packet.priority`。
  - **业务优先级重划（[TunnelService.js](file:///e:/nodejs/serialSync/src/core/services/TunnelService.js)、[HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)、[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js)）**：`TUNNEL_DATA` 与 HTTP 大响应分片 `PT.CHUNK (0x34)` 降至 `P2`，聊天文件分块 `FILE_CHUNK_REQ/RESP` 降至 `P3`；聊天、控制信令、服务发现与小 API 保持 `P1`，心跳保持 `P0`。

### [阶段性重构：TCP 隧道发布/订阅统一模型与虚拟端口池收敛 (v3.0.17)]
- **改造概述**：
  - **发布即授权与服务 ID 寻址（[TunnelService.js](file:///e:/nodejs/serialSync/src/core/services/TunnelService.js)）**：移除旧版 `enabled`、`allowRemoteTunnel`、`targetWhitelist`、`clientTunnels` 与总开关；`OPEN_REQ` 改为仅携带 `serviceId`，由发布端通过 `serviceResolver` 在本地解析真实 `host:port`（未发布返回 `OPEN_REJ`）；提供 `startTcpPort` / `stopTcpPort` 按需启停监听（默认 `0.0.0.0` 并伴随 `::1` 回环），底层 `0x60 / 0x61` 协议分片与多路复用不变。
  - **统一服务注册、TCP 探活与虚拟端口池（[HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)、[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)、[default.json.example](file:///e:/nodejs/serialSync/config/default.json.example)）**：`HttpProxyService` 新增 `mode: 'tcp'` 注册持久化（兼容 `tcp://host:port` 与 `host:port`）及原生 TCP 握手探活；`services.virtualPorts` 增加 `type: 'http' | 'tcp'` 共用同一端口池与冲突检查，绑定远程 TCP 服务时自动解析完整 `targetNode` 实现定向路由；`AppController` 调整启动接线顺序后再加载持久化虚拟端口；清理废弃的 `/api/tunnel/start`、`/api/tunnel/stop` 路由与配置模板中的 `tunnel` 块。
  - **前端统一与精简（[ServiceManager.jsx](file:///e:/nodejs/serialSync/src/web/src/features/api-forwarder/ServiceManager.jsx)、[SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx)）**：`ServiceManager.jsx` 支持三种模式（透明反代 / TCP 隧道 / 精确路由），添加/编辑弹窗对调「代理模式」与地址输入顺序，本地与远程卡片新增绿色 `TCP 隧道` 徽章并复用「绑定端口」弹窗展示 `TCP 监听`；彻底移除 `SettingsModal.jsx` 中的「TCP 隧道」Tab 与对应表单状态。

### [阶段性修复与清理：修复设置页 Peers 删除被心跳覆写及清理历史冗余资产 (v3.0.16)]
- **改造概述**：
  - **修复设置页未保存表单被心跳覆写（[SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx)）**：将 `[isOpen, isUnlocked, config]` 的 `useEffect` 拆分为独立监听 `[config?.security?.isDefault]` 同步默认密码标记与 `[isOpen, isUnlocked]` 初始化拉取配置，彻底解决 WebSocket 定期 `status` 推送重拉旧配置导致 Peers 无法删除的问题。
  - **清理过期文档、冗余脚本与前端死代码（[README.md](file:///e:/nodejs/serialSync/README.md)）**：删除 7 份过时历史设计/计划文档（保留 [architecture_design.md](file:///e:/nodejs/serialSync/docs/architecture_design.md) 与 [SESSION_HANDOFF.md](file:///e:/nodejs/serialSync/docs/SESSION_HANDOFF.md)）、删除 `scripts/clean.ps1`、`scripts/echo-server.js`、`.eslintrc.js`、`.prettierrc` 及孤立无引用的 `src/web/src/features/file-transfer/` 目录，并同步更新 `README.md` 索引链接。
  - **跨平台锁文件治理（[.gitignore](file:///e:/nodejs/serialSync/.gitignore)）**：在 `.gitignore` 中加入 `package-lock.json`，规避 Windows 开发与 Debian 生产部署间的跨平台锁文件冲突。

### [阶段性演进：居中双 Tab 布局重构、系统设置管理密码与串口授权脚本优化 (v3.0.15)]
- **改造概述**：
  - **居中双 Tab 布局与零抖动滚动（[MainLayout.jsx](file:///e:/nodejs/serialSync/src/web/src/layout/MainLayout.jsx)、[App.jsx](file:///e:/nodejs/serialSync/src/web/src/App.jsx)、[LiveTaskStream.jsx](file:///e:/nodejs/serialSync/src/web/src/features/dashboard/LiveTaskStream.jsx)、[index.css](file:///e:/nodejs/serialSync/src/web/src/index.css)）**：将原 6:6 左右分屏从中心拆分为 `聊天` 与 `API 服务` 两个一级 Tab 并保留挂载状态；顶栏与内容区统一收拢至 `max-w-6xl` 居中容器，顶栏采用 `h-16` 与 `grid-cols-[1fr_auto_1fr]` 保证 Tab 胶囊绝对居中，左右节点徽章与连接状态胶囊统一为 `h-7` 紧凑样式；底部 `LiveTaskStream` 按 `group`（`chat` / `tools`）拆分为对应两组两栏；新增 `.scrollbar-gutter-both`（`scrollbar-gutter: stable both-edges`）消除外层垂直滚动条出现时的左右跳动。
  - **聊天区顶栏、侧栏与可拉伸输入区精修（[ChatView.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatView.jsx)）**：聊天顶栏与右侧 `w-56` 在线节点侧栏采用等高共线 `h-11` 顶栏，侧栏右上角提供 `PanelRightClose` / `PanelRightOpen` 收起展开按钮并移除“我”标签；`昵称：` 轻量输入框移至侧栏底部；消息输入区全宽拉通并与侧栏下边框对齐，输入框默认 `44px` 与发送按钮等高，支持右下角 `resize-y` 拖拽手柄向下自然延伸页面。
  - **系统设置管理密码保护（[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)、[SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx)、[default.json.example](file:///e:/nodejs/serialSync/config/default.json.example)）**：新增 `security.adminPasswordHash` 配置项（向后兼容旧版生产环境配置，未设置时默认密码 `admin`），使用 SHA-256 与 `crypto.timingSafeEqual` 校验且 `getStatus()` 仅下发 `{ isDefault }` 脱敏标记；提供 `/api/settings/verify-password` 与 `/api/settings/change-password` 接口；前端接入解锁验证窗（解锁状态持久化至 `sessionStorage` 直至关闭浏览器）及独立「管理密码」Tab。
  - **根目录 Debian 串口授权脚本优化（[setup-serial.sh](file:///e:/nodejs/serialSync/setup-serial.sh)、[README.md](file:///e:/nodejs/serialSync/README.md)）**：将 `scripts/grant-serial-permission.sh` 移至根目录并更名为 `setup-serial.sh`（Git 权限 `100755` 免手动 `chmod +x`），补充无 `sudo` 环境下自动回退 `su -c` 提示输入 root 密码逻辑，并同步更新 `README.md`。

### [阶段性优化：聊天空昵称支持、在线列表 IP 展示与 @ 交互细化 (v3.0.14)]
- **改造概述**：
  - **允许空昵称（[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)、[ChatView.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatView.jsx)）**：`resolveUsername` 区分未传与显式空串，清空昵称时同步清理 `ipUsers` 绑定并返回空串；WS `presence_update` 与文件上传接口均显式透传空昵称。
  - **在线列表展示与 `@` 交互优化（[ChatView.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatView.jsx)）**：在线用户列表有昵称时显示 `昵称 (IP)`、空昵称时仅显示 `IP`；去除气泡内 `@` 高亮与侧栏底部提示文字；本机当前客户端不可被 `@` 点击，且同条消息内对同一目标 `@` 自动去重，支持同时 `@` 多名不同用户。

### [阶段性演进：服务端聊天记录持久化分页、跨网撤回与在线节点人员列表 (v3.0.13)]
- **改造概述**：
  - **服务端聊天记录持久化与文件索引恢复（[ChatHistoryService.js](file:///e:/nodejs/serialSync/src/core/services/ChatHistoryService.js)、[AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)）**：新增 `ChatHistoryService` 将文本消息与文件通知卡片持久化至 `data/chat-history.json`（保留最近 100 条、支持 `is_delete` 软删除、按需向前分页与重启恢复 `RelayService.fileIndex`），彻底解决未打开网页时漏收消息与文件卡片失效的问题。
  - **协议扩展与全网在线人员表（[MessageService.js](file:///e:/nodejs/serialSync/src/core/services/MessageService.js)、[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)）**：扩展 `0x11`（`MSG_DELETE` 跨网撤回）与 `0x12`（`NODE_PRESENCE` 在线节点与人员同步）；`ApiServer` 新增 `/api/chat/history`、`/api/chat/messages/:msgId` 路由，支持 WS 客户端 IP/昵称在线追踪及 `/api/download` 还原文件名下载。
  - **前端分页、可折叠在线侧栏与文件气泡衔接（[appStore.js](file:///e:/nodejs/serialSync/src/web/src/store/appStore.js)、[WebSocketService.jsx](file:///e:/nodejs/serialSync/src/web/src/services/WebSocketService.jsx)、[ChatView.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatView.jsx)、[ChatMessage.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatMessage.jsx)、[FileBubble.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/FileBubble.jsx)）**：移除 `localStorage` 消息缓存改为建连默认拉取最近 10 条并支持顶部手动翻页加载 10 条（保持滚动位置）；新增可折叠右侧在线节点/用户列表与点击 `@` 提及高亮；省略己方 `"Me"` 标签并支持悬停软删除自己消息；历史文件气泡通过 `fileMeta` 无缝衔接拉取与下载。

### [阶段性修复：串口与 LAN 中继并发在线状态展示修复 (v3.0.12)]
- **改造概述**：
  - 修复 [MainLayout.jsx](file:///e:/nodejs/serialSync/src/web/src/layout/MainLayout.jsx) 在串口（`linkReady`）与 LAN 中继（`relayReady`）同时在线时仅展示串口名称、遗漏 `LAN 中继在线` 标识的问题，统一呈现为 `<端口> · LAN 中继在线`。

### [阶段性修复：首次部署配置自动初始化与多网连接状态指示修复 (v3.0.11)]
- **改造概述**：
  - **首次部署配置自动初始化（[configUtils.js](file:///e:/nodejs/serialSync/src/utils/configUtils.js)、[server/index.js](file:///e:/nodejs/serialSync/src/server/index.js)、[cli.js](file:///e:/nodejs/serialSync/src/cli.js)）**：新增 `ensureDefaultConfig()` 工具函数，在 `node-config` 加载前检测 `config/default.json` 是否存在，缺失时自动从 `config/default.json.example` 复制初始化，彻底解决生产/PM2 部署因缺少配置文件导致工作进程崩溃及看门狗无限重启的问题；同步清理 [default.json.example](file:///e:/nodejs/serialSync/config/default.json.example) 中的示例服务、个人桌面路径与示例隧道，确保初始化状态干净。
  - **多网连接状态指示修复（[appStore.js](file:///e:/nodejs/serialSync/src/web/src/store/appStore.js)、[MainLayout.jsx](file:///e:/nodejs/serialSync/src/web/src/layout/MainLayout.jsx)）**：在前端状态库同步 `relayStatus`，并在顶栏右上角状态指示器中综合判断串口 `linkReady` 与局域网中继 `relayStatus.relayReady`，修复仅通过 LAN 中继通信、串口无对端时仍显示橙灯 `(等待对端)` 的问题。

### [阶段性优化：LAN 中继地址归一化、跨网发现联动与远程服务按节点分组展示 (v3.0.10)]
- **改造概述**：
  - **LAN 中继建连与链路稳定性加固（[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js) & [AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)）**：
    - 新增 `_normalizePeerUrl` 并在 `setPeers` 中调用，兼容裸 IP / `host:port` 输入并自动补全为 `ws://<host>:3003/relay`（去重），避免配置格式不完整被静默过滤导致 LAN 中继未建连；
    - 在 `_onPeerDisconnected` 中校验 `this.peers.get(peerEntry.id) === peerEntry`，防止重连竞态下旧连接关闭误删新连接的 `RouteEngine` 链路；
    - 在 `handshake` 注册 `lan:${linkKey}` 后触发 `peer_ready` 事件，由 `AppController` 延迟 500ms 自动广播本地服务与服务发现请求，打通 LAN 建连后的跨网服务同步。
  - **前端设置归一化与远程服务按节点分组（[SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx) & [ServiceManager.jsx](file:///e:/nodejs/serialSync/src/web/src/features/api-forwarder/ServiceManager.jsx)）**：
    - 在设置弹窗抽取 `handleAddPeer`，添加对端时即时归一化为 `ws://host:port/relay`；
    - 在服务管理面板按 `nodeId` 对远程服务聚合分组并稳定排序，支持可折叠分组头、节点标识与服务计数展示，同时将复制/调用反馈标识对齐为 `serviceCallId`。

### [阶段性收尾：统一 `RouteEngine` 聊天文件分块拉取、清理旧版 Gateway 与 UI/链路防冲突加固 (v3.0.9)]
- **改造概述**：
  - **聊天文件传输架构统一（[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js) & [RouteEngine.js](file:///e:/nodejs/serialSync/src/core/router/RouteEngine.js) & [AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)）**：彻底剥离聊天文件拉取对 `FileTransferService` 单跳串口帧的依赖，统一接入 `RouteEngine` 原生协议（`0x50 FILE_RELAY_REQ` / `0x51 FILE_RELAY_RESP` / `0x52 FILE_CHUNK_REQ` / `0x53 FILE_CHUNK_RESP`），支持 LAN HTTP 优先拉取、跨网 4KB 分块拉取（含超时重试与实时进度推送）、`.staging/<md5>.part` 原子落盘与 MD5 校验、以及 `activePulls` Singleflight 并发合并。
  - **清理旧版 `gateway` 兼容逻辑（[HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)、[ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)、[default.json](file:///e:/nodejs/serialSync/config/default.json)、[default.json.example](file:///e:/nodejs/serialSync/config/default.json.example)）**：统一收敛为 `transparent`（透明反代 + 虚拟端口持久化与端口冲突校验）与 `exact`（精确路由）两种模式。
  - **节点重名防冲突加固（[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js)）**：局域网链路注册优先使用不可变 `nodeId`（`lan:${nodeId}`），彻底消除 `nodeName` 重名导致链路覆盖的隐患。
  - **前端 UI 与日志分类精简（[ServiceManager.jsx](file:///e:/nodejs/serialSync/src/web/src/features/api-forwarder/ServiceManager.jsx)、[SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx)、[MainLayout.jsx](file:///e:/nodejs/serialSync/src/web/src/layout/MainLayout.jsx)、[ChatMessage.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatMessage.jsx)、[FileBubble.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/FileBubble.jsx)、[LiveTaskStream.jsx](file:///e:/nodejs/serialSync/src/web/src/features/dashboard/LiveTaskStream.jsx)、[WebSocketService.jsx](file:///e:/nodejs/serialSync/src/web/src/services/WebSocketService.jsx)、[appStore.js](file:///e:/nodejs/serialSync/src/web/src/store/appStore.js)）**：去除界面中冗余的 `network` 域名显示；区分透明反代与精确路由操作入口；增加虚拟端口冲突校验与自动避让；修正底部四栏日志（`API Proxy` 命名、文件错误归入 `FILE` 栏、相邻重复日志去重）。

### [阶段性演进：聊天文件 MD5 分站仓库、Singleflight 并发合并与 IP-用户名对照表 (v3.0.8)]
- **改造概述**：
  - 新增 [fileUtils.js](file:///e:/nodejs/serialSync/src/utils/fileUtils.js) 提供流式 `computeFileMd5()`，以 32 位 MD5 作为聊天界面文件全网内容唯一标识。
  - 在 [AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js) 改造 `sendFile` 为「按需拉取（先广播轻量 MD5 元数据卡片，点击接收后再拉取）」；新增局域网 `IP <-> 用户名` 持久化对照表与自动绑定解析（`resolveUsername`）。
  - 在 [RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js) 落地沿途分站仓库 `received/.staging/`（`.part` 原子落盘 + MD5 校验转正）与 `activePulls` Singleflight 并发请求合并锁，消除多人同时下载对串口的重复占用。
  - 在 [ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js) 与 [SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx) 接入 IP 自动识别与对照表管理面板。
  - 新增零依赖透明反代测试源服务 [test-source-server.js](file:///e:/nodejs/serialSync/scripts/test-source-server.js)。

### [阶段性重构：HTTP/1.1 通用透明反向代理（Virtual Port）与网络域自动派生 (v3.0.7)]
- **改造概述**：
  - 固化两阶段架构演进方案文档 [v4_architecture_refactor_plan.md](file:///e:/nodejs/serialSync/docs/v4_architecture_refactor_plan.md)。
  - 在 [HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js) 实现 `transparent` 透明反代模式与本地独立虚拟端口监听（`startVirtualPort` / `stopVirtualPort` / `loadVirtualPortsFromConfig`），支持 Raw Request Forwarding、基于 `Buffer.concat` 的二进制安全响应与完整状态码/响应头透传，以及原生 `zlib` 串口自动压缩。
  - 在 [AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js) 实现 `identity.network` 基于 `nodeId` 自动派生（`net-${nodeId}`）与覆写保护，避免人为错配导致断网。
  - 在 [ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js) 修复 `_resolveProxyTarget` 三段式 FQDN 解析截断问题，并新增虚拟端口管理接口（`/api/services/virtual-ports*`）。
  - 在 [ServiceManager.jsx](file:///e:/nodejs/serialSync/src/web/src/features/api-forwarder/ServiceManager.jsx) 与 [SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx) 适配透明反代模式、虚拟端口绑定弹窗与只读自动派生网络域展示。

### [里程碑：服务发现实时对齐、微服务全限定名寻址与不可变物理真 ID 架构落地]
- **重构成果概述**：
  1. **服务发现增量对齐与自清理机制**：
     - 在 [HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js) 实现发送方关联对齐（Reconciliation）：当收到对端服务列表广播时，自动比对并淘汰历史已记录但对端已下线的陈旧服务。
     - 增加 `broadcastLocalServices()`，在本地服务注册/注销时立刻向全网广播 `PT.LIST`，配合 WebSocket 事件推送实现前端双端秒级无感同步。
  2. **微服务全限定名 (FQDN) 寻址与自拦截 Bug 彻底修复**：
     - 修复 `pullService` 优先级倒置 Bug：颠倒了原先“本地优先”的逻辑，使远程微服务与三段式全限定名优先进入网络路由引擎，彻底解决 Node-A 调用对端 `system_info` 却拦截在本端执行返回自身配置的痛点。
     - 升级服务标识为三层全限定名 `{network}/{nodeName}/{serviceId}`，并提供 `{network}/{serviceId}` 和 `{serviceId}` 的平滑别名解析。
     - 升级 [ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js) 远程调用 REST 接口以支持全路径转发，并在前端 [ServiceManager.jsx](file:///e:/nodejs/serialSync/src/web/src/features/api-forwarder/ServiceManager.jsx)、[ChatMessage.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/ChatMessage.jsx)、[FileBubble.jsx](file:///e:/nodejs/serialSync/src/web/src/features/chat/FileBubble.jsx) 呈现多网节点来源角标。
  3. **8 位小写字母+数字不可变底层真 ID (nodeId) 架构**：
     - 确立物理实体与上层逻辑身份解耦原则：底层物理设备以不可变 8 位字母加数字（严格正则 `/^[a-z0-9]{8}$/`，不含下划线）为真 ID，上层自由配置 `{network}/{nodeName}`。
     - 在 [AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js) 实现初次启动自生成与自动持久化至 `config/default.json`，且在运行时配置更新中被保护免遭覆写。
     - 贯通网络层 [RoutePacket.js](file:///e:/nodejs/serialSync/src/core/router/RoutePacket.js)、[RouteEngine.js](file:///e:/nodejs/serialSync/src/core/router/RouteEngine.js)、[HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)、[MessageService.js](file:///e:/nodejs/serialSync/src/core/services/MessageService.js)、[RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js)、[TunnelService.js](file:///e:/nodejs/serialSync/src/core/services/TunnelService.js) 全线身份流转与握手协议。
     - 在 Web UI 顶栏 [MainLayout.jsx](file:///e:/nodejs/serialSync/src/web/src/layout/MainLayout.jsx) 与设置面板 [SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx) 呈现只读 `nodeId` 标识。
- **最新已就绪核心资产 (严禁重复返工)**：
  1. [src/core/services/HttpProxyService.js](file:///e:/nodejs/serialSync/src/core/services/HttpProxyService.js)
  2. [src/core/interface/AppController.js](file:///e:/nodejs/serialSync/src/core/interface/AppController.js)
  3. [src/core/router/RoutePacket.js](file:///e:/nodejs/serialSync/src/core/router/RoutePacket.js) & [src/core/router/RouteEngine.js](file:///e:/nodejs/serialSync/src/core/router/RouteEngine.js)
  4. [src/core/services/MessageService.js](file:///e:/nodejs/serialSync/src/core/services/MessageService.js)
  5. [src/core/services/RelayService.js](file:///e:/nodejs/serialSync/src/core/services/RelayService.js)
  6. [src/core/services/TunnelService.js](file:///e:/nodejs/serialSync/src/core/services/TunnelService.js)
  7. [src/server/ApiServer.js](file:///e:/nodejs/serialSync/src/server/ApiServer.js)
  8. [src/web/src/layout/MainLayout.jsx](file:///e:/nodejs/serialSync/src/web/src/layout/MainLayout.jsx) & [src/web/src/features/settings/SettingsModal.jsx](file:///e:/nodejs/serialSync/src/web/src/features/settings/SettingsModal.jsx)
- **本轮开发确立的核心规范与红线**：
  - `nodeId` 生成与格式规则：小写英文字母与数字混合随机生成，长度严格固定为 8 位，严禁包含下划线，避免与复合键切分混淆。
  - 寻址匹配原则：`RoutePacket.matchesDestination` 优先支持对端 `nodeId` 物理直达，并兼容上层 `{network}/{nodeName}` 逻辑寻址。

---

## 🛠️ 最近一次工程与工作流维护记录 (Last Workflow Maintenance)
- **维护时间**：2026-12-08
- **维护内容**：在 `.gitignore` 中忽略运行时聊天记录目录 `data/`，避免本地聊天记录被 Git 追踪。

---

## 📜 历史交接归档流水 (Archive History)
| 日期 | 版本 | 类型 | 关键成果概述 |
| :--- | :--- | :--- | :--- |
| 2026-12-25 | 3.0.23 | feat | 统一 npm 运维命令（新增 dev/pm2:start|restart|stop|delete|logs，移除 prod/deploy/app），ApiServer 内嵌 Vite HMR 实现单进程同端口开发模式并修复 Tailwind/PostCSS 路径解析 |
| 2026-12-25 | 3.0.22 | fix | 修复聊天区文件拉取无法停止的问题，新增队列帧丢弃即时释放带宽、跨网/LAN .part 断点续传、精简气泡停止交互并消除 MD5 寻址按文件名误命中隐患 |
| 2026-12-23 | 3.0.21 | feat | API 服务列表支持按目标主机 IP 分组（单 IP 自动省略冗余嵌套），远程节点组头展示局域网 IP 并在 IP 变更时自动重播服务列表 |
| 2026-12-23 | 3.0.20 | feat | 统一本机局域网 IP 解析并应用于在线节点回环 IP 转换，设置弹窗新增 identity.localIp 手动指定与热更新 |
| 2026-12-23 | 3.0.19 | feat | 虚拟端口透明代理转发兜底补全 X-Forwarded-For 来源 IP |
| 2026-12-23 | 3.0.18 | feat | 打通 ARQ 窗口背压激活四级流量优先级调度，新增防饥饿与 RoutePacket 多跳优先级透传并重划业务优先级分层 |
| 2026-12-23 | 3.0.17 | feat | 重构 TCP 隧道为发布/订阅统一模型（mode: tcp），收敛 HTTP/TCP 虚拟端口池并移除设置页旧版 TCP 隧道 Tab 与白名单 |
| 2026-12-16 | 3.0.16 | fix | 修复设置页 WS 心跳覆写未保存表单导致 Peers 无法删除的问题，清理过期文档/脚本/前端死代码并忽略 package-lock.json |
| 2026-12-16 | 3.0.15 | feat | 重构居中双 Tab 布局与聊天侧栏/可拉伸输入区，新增系统设置管理密码校验与修改 Tab，迁移并优化根目录串口授权脚本 setup-serial.sh |
| 2026-12-08 | 3.0.14 | feat | 支持空昵称、在线列表显示 IP、去除气泡 @ 高亮及底部提示、禁止 @ 自己并支持同消息 @ 去重 |
| 2026-12-08 | 3.0.13 | chore | 在 .gitignore 中忽略运行时聊天记录目录 data/ |
| 2026-12-08 | 3.0.13 | feat | 新增服务端聊天记录持久化分页（保留100条/默认拉取10条）、单条跨网撤回软删除、全网在线节点人员列表与 @ 提及及历史文件气泡衔接 |
| 2026-11-25 | 3.0.12 | fix | 修复串口与 LAN 中继同时在线时右上角状态栏未叠加显示 LAN 中继在线的问题 |
| 2026-11-25 | 3.0.11 | fix | 新增 config/default.json 启动自动初始化并清理配置模板，修复 LAN 中继在线时右上角状态误显等待对端的问题 |
| 2026-11-25 | 3.0.10 | chore | 新增 Debian 13 串口授权脚本、更新 README 至 v3.0.10 现状并清理过时文件 |
| 2026-11-23 | 3.0.10 | feat | 修复 LAN 中继裸 IP 过滤与断线竞态，补齐 peer_ready 跨网服务发现联动，实现远程服务按节点分组折叠展示 |
| 2026-11-19 | 3.0.9 | feat | 统一 RouteEngine 聊天文件分块拉取协议（0x50-0x53），清理旧版 gateway 逻辑，加固节点重名链路隔离与 UI/日志体验 |
| 2026-11-19 | 3.0.8 | feat | 落地聊天文件 MD5 按需拉取、沿途分站仓库与 Singleflight 并发合并、IP-用户名对照表及透明反代测试源服务 |
| 2026-11-19 | 3.0.7 | feat | 重构 HTTP/1.1 通用透明反代（Virtual Port、Binary-Safe 透传、zlib 压缩）与网络域自动派生，固化 v4 开发方案文档 |
| 2026-11-18 | 3.0.6 | fix | 修复 Windows 7 + Node.js 18 下 os.hostname() 抛出 ENOSYS 启动崩溃，新增 getSafeHostname() 安全回退 |
| 2026-10-16 | 3.0.5 | feature | 实现服务发现自动清理对齐、微服务全限定名寻址与 8 位字母数字不可变 nodeId 架构全栈贯通 |
| 2026-10-16 | 3.0.4 | refactor | 完成多网单串口路由、LAN多对端总线、跨网API网关、TCP端口转发隧道重构与WebUI设置适配 |
| 2026-10-11 | 1.0.0.0 | init | 初始化工程脚手架与通用协同工作流 |
