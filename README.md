# SerialSync - 串口通信与多网协同工具 (v3.0.10)

![Version](https://img.shields.io/badge/version-3.0.10-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D16.0.0-green.svg)
![Platform](https://img.shields.io/badge/platform-windows%20%7C%20linux%20%7C%20kylin-orange.svg)

SerialSync 是一个基于 Node.js 的现代化串口通信、多网路由与文件同步工具，专为工业现场、隔离网络及串口调试场景设计。

## ✨ 核心特性

- **高可靠传输与热重启自愈**：采用 **COBS** 衬垫编码与 **CRC-16** 校验消除粘包与数据溢出，结合 **ARQ 可靠传输层** 与 `PING` Session ID 检测实现单端重启秒级自愈。
- **多网路由与 LAN 中继**：内置 `RouteEngine` 多网路由引擎、8 位不可变物理真 ID（`nodeId`）寻址与 LAN WebSocket 中继总线（`RelayService`），支持串口与局域网混合组网。
- **现代化 Web UI**：
  - **50/50 布局**：聊天区域与工具/同步面板等宽显示，视野更均衡。
  - **实时任务流**：四列日志展示（`System`, `File Transfer`, `API Proxy`, `File Sync`），支持独立滚动与像素级对齐。
- **HTTP API 代理与透明反代**：统一支持 **`transparent`（透明反代 / 本地虚拟端口 Virtual Port）** 与 **`exact`（精确路由）** 两种模式，支持远程服务按节点分组展示、Binary-Safe 透传与 `zlib` 自动压缩。
- **文件传输与同步**：聊天文件支持基于 MD5 的按需分块拉取（`0x50–0x53`）、沿途分站仓库缓存与 Singleflight 并发合并；文件同步支持局域网/串口双模式及断点续传。
- **TCP 端口转发隧道**：支持跨串口/跨网 TCP 端口映射转发（`TunnelService`）。
- **系统热重启**：Web UI 支持修改端口配置并一键重启，跨平台进程树清理。

## 🚀 快速开始

### 环境要求
- **Node.js**: 推荐使用 **v18.16.1** (LTS)。
  > [!NOTE]
  > v18.16.1 是 Windows 7 可用的最后一个稳定版本，具有最佳的兼容性。

### 安装
```bash
# 安装所有依赖 (含自动执行前端安装)
npm install
```
> [!NOTE]
> 首次启动时若缺少 `config/default.json`，系统会自动从 `config/default.json.example` 复制初始化；也可在启动前手动复制并按需修改串口等配置。

### Linux (Debian 13) 串口权限授权
在 Debian 13 等 Linux 系统中，普通用户默认无权访问 `/dev/ttyUSB*`、`/dev/ttyACM*`、`/dev/ttyS*` 等串口设备（归属 `dialout` 组）。新部署时可运行脚本一键为当前用户授权：
```bash
./setup-serial.sh
# 若非 Git 克隆导致无执行权限，可直接运行：bash setup-serial.sh
# 或为指定用户授权：./setup-serial.sh <用户名>
```
> [!IMPORTANT]
> 授权后需**重新登录**（或重启系统）使组权限全局生效；若仅在当前终端临时验证，可执行 `newgrp dialout`。

### 模式一：开发模式 (日常开发调试)
单进程内嵌 Vite HMR 中间件，前后端共用生产端口（默认 `3003`），支持前端热更新与后端自动重启。
```bash
npm run dev
```
- 访问地址：`http://localhost:3003`（与 `config/default.json` 中 `server.port` 保持一致）
- 修改前端（`src/web/`）触发 Vite HMR 毫秒级热更新，不重启串口连接
- 修改后端（`src/` 下除 `src/web/` 外文件）由 `nodemon` 自动重启服务

### 模式二：裸机生产运行 (无需 PM2)
构建前端后直接启动后端（后端自动托管构建产物）。
```bash
npm run build   # 构建前端 (代码更新后执行一次)
npm start       # 启动生产服务 (秒开)
```
- 仅占用一个端口（默认 `3003`），API + 前端静态资源统一托管
- 适合不想引入额外工具的简易部署

### 模式三：PM2 生产部署 (推荐)
交给 PM2 管理，支持自动重启、日志轮转、开机启动。
```bash
npm run build        # 构建前端 (代码更新后执行一次)
npm run pm2:start    # 启动 PM2
pm2 status           # 查看状态
npm run pm2:logs     # 查看实时日志
npm run pm2:restart  # 重启 (无需重新 build)
npm run pm2:stop     # 停止
npm run pm2:delete   # 停止并移除 PM2 托管进程
pm2 startup          # 设置开机自启
```

### 环境清理
```bash
npm run clean    # 杀掉 Node 进程并清理 node_modules
```

## 📁 目录结构

```text
serial-sync/
├── config/             # 系统配置文件
├── docs/               # 详细手册与设计文档
├── scripts/            # 工具脚本 (含 clean.js、test-source-server.js)
├── src/
│   ├── core/           # 核心协议与业务引擎 (interface, router, services, transport)
│   ├── server/         # API Server 逻辑 (Express & WebSocket)
│   ├── utils/          # 公共工具函数 (文件 MD5 校验等)
│   ├── web/            # React 前端代码 (Vite & TailwindCSS)
│   ├── cli.js          # 命令行交互入口
│   ├── index.js        # 核心服务入口
│   └── launcher.js     # 开发模式多进程启动器
├── ecosystem.config.js # PM2 生产部署配置
├── setup-serial.sh     # Debian/Linux 串口权限一键授权脚本
└── package.json        # 项目配置与自动化钩子
```

## 🛠️ 开发与维护

详见 [系统架构设计 (Architecture Design)](docs/architecture_design.md)。

---
*© 2024-2026 SerialSync Team. 串口连接，同步未来。*