/**
 * ApiServer.js
 * 基于 Express 和 WebSocket 的 API 服务层
 * 为 Web UI 和桌面应用提供 REST API 和实时事件流
 */

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { createRequire } = require('module');
const AppController = require('../core/interface/AppController');
const { logger } = require('../utils/logger');
const { getLocalLanIp } = require('../utils/osUtils');

class ApiServer {
    constructor(port, options = {}) {
        if (!port) {
            throw new Error('ApiServer: Port is required');
        }
        this.port = port;
        this.devMode = Boolean(options.devMode);
        this.viteServer = null;
        this.app = express();
        this.server = http.createServer(this.app);
        this.wss = new WebSocket.Server({ noServer: true });
        this.controller = new AppController();
        this.controller.relayService.setLocalHttpPort(this.port);
        this.logger = logger.create('ApiServer');

        this._initMiddleware();
        this._setupRoutes();
        this._setupWebSockets();
        this._bindEvents();
    }

    _initMiddleware() {
        this.app.use(cors());
        this.app.use(express.json({ limit: '1mb' }));

        // 生产模式：托管前端构建产物 (src/web/dist)
        // 仅当 NODE_ENV=production 且 dist 目录存在时启用
        // 开发模式即使存在 dist 也不会误触发，前端始终由 Vite dev server 提供
        const distPath = path.join(__dirname, '..', 'web', 'dist');
        if (process.env.NODE_ENV === 'production' && fs.existsSync(distPath)) {
            this.logger.info(`生产模式：托管前端静态资源 ${distPath}`);
            this.app.use(express.static(distPath));
            this._servingStatic = true;
        }
    }

    _resolveClientIpInfo(req) {
        if (!req) return { ip: '', isLoopback: false };
        const fwd = req.headers && req.headers['x-forwarded-for'];
        const raw = (typeof fwd === 'string' && fwd.split(',')[0]) || req.socket?.remoteAddress || req.ip || '';
        const normalized = this.controller.normalizeIp(raw);
        const isLoopback = normalized === '127.0.0.1' || normalized === '::1';
        const ip = isLoopback ? (getLocalLanIp() || normalized) : normalized;
        return { ip, isLoopback };
    }

    _getClientIp(req) {
        return this._resolveClientIpInfo(req).ip;
    }

    _setupRoutes() {
        const router = express.Router();

        // 配置上传
        const uploadDir = path.join(process.cwd(), 'uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

        const upload = multer({
            storage: multer.diskStorage({
                destination: (req, file, cb) => cb(null, uploadDir),
                filename: (req, file, cb) => {
                    // 修复中文文件名乱码: Multer 默认使用 latin1，需转回 utf8
                    const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
                    cb(null, originalName);
                }
            })
        });

        // 1. 获取串口列表
        router.get('/ports', async (req, res) => {
            try {
                const ports = await this.controller.listPorts();
                res.json(ports);
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 2. 连接串口
        router.post('/connect', async (req, res) => {
            const { path, baudRate } = req.body;
            if (!path) return res.status(400).json({ error: 'Path is required' });
            try {
                await this.controller.connect(path, baudRate || 115200);
                res.json({ success: true });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 3. 断开连接
        router.post('/disconnect', async (req, res) => {
            try {
                await this.controller.disconnect();
                res.json({ success: true });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 4. 获取/设置配置
        router.post('/config', (req, res) => {
            const config = req.body;
            try {
                this.controller.setSystemConfig(config);
                res.json({ success: true, config });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 4.1. 设置页管理密码校验与修改
        router.post('/settings/verify-password', (req, res) => {
            const { password } = req.body || {};
            const result = this.controller.verifyAdminPassword(password);
            if (!result.valid) {
                return res.status(401).json({ success: false, error: '管理密码错误' });
            }
            res.json({ success: true });
        });

        router.post('/settings/change-password', (req, res) => {
            const { currentPassword, newPassword } = req.body || {};
            const result = this.controller.changeAdminPassword(currentPassword, newPassword);
            if (!result.success) {
                return res.status(result.status || 400).json({ success: false, error: result.error });
            }
            res.json({ success: true });
        });

        // 4.5. 触发系统重启（智能适配运行模式）
        router.post('/system/restart', (req, res) => {
            res.json({ success: true, message: 'Restarting...' });

            setTimeout(() => {
                if (process.env.NODE_ENV === 'production') {
                    // 生产模式：exit(0) 触发 index.js 看门狗 或 PM2 自动重启
                    this.logger.info('生产模式重启：退出等待看门狗重新孵化...');
                    process.exit(0);
                } else {
                    // 开发模式：exit(42) 触发 launcher.js 重新孵化
                    this.logger.info('开发模式重启：退出码 42 触发 launcher 重新孵化');
                    process.exit(42);
                }
            }, 500);
        });

        // 5. 发送聊天消息 (自动绑定/解析局域网 IP 对应用户名，允许显式空昵称)
        router.post('/send/chat', (req, res) => {
            const { text, sender } = req.body;
            if (!text) return res.status(400).json({ error: 'Text is required' });
            const clientIp = this._getClientIp(req);
            const hasExplicitNick = sender && Object.prototype.hasOwnProperty.call(sender, 'nickname');
            const resolvedNickname = this.controller.resolveUsername(
                clientIp,
                hasExplicitNick ? sender.nickname : undefined
            );
            const message = this.controller.sendChat(text, { ...(sender || {}), nickname: resolvedNickname, ip: clientIp });
            res.json({ success: true, nickname: resolvedNickname, message });
        });

        // 5.1 分页获取聊天历史记录 (默认最近 10 条)
        router.get('/chat/history', (req, res) => {
            try {
                const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 10, 100));
                const before = req.query.before || null;
                const data = this.controller.getChatHistory({ limit, before });
                res.json({ success: true, data });
            } catch (err) {
                res.status(500).json({ success: false, error: err.message });
            }
        });

        // 5.2 软删除自己发送的单条消息并全网同步撤回
        router.delete('/chat/messages/:msgId', (req, res) => {
            const clientIp = this._getClientIp(req);
            const result = this.controller.deleteChatMessage(req.params.msgId, clientIp);
            if (!result.success) {
                return res.status(result.status || 400).json(result);
            }
            res.json(result);
        });

        // 5.3 清空本地聊天记录 (软删除)
        router.delete('/chat/history', (req, res) => {
            this.controller.clearChatHistory();
            res.json({ success: true });
        });

        // 6. 发送文件 (支持 multipart 上传或本地路径，自动解析 IP 用户名)
        router.post('/send/file', upload.single('file'), async (req, res) => {
            let filePath;
            if (req.file) {
                filePath = req.file.path;
            } else if (req.body.path) {
                filePath = req.body.path;
            } else {
                return res.status(400).json({ error: 'File or path is required' });
            }

            const clientIp = this._getClientIp(req);
            const hasExplicitNick = (req.body && Object.prototype.hasOwnProperty.call(req.body, 'nickname'))
                || (req.query && Object.prototype.hasOwnProperty.call(req.query, 'nickname'));
            const explicitNick = hasExplicitNick ? (req.body.nickname ?? req.query.nickname ?? '') : undefined;
            const nickname = this.controller.resolveUsername(clientIp, explicitNick);

            try {
                const { fileId, msgId, message } = await this.controller.sendFileWithRecord(filePath, nickname, clientIp);
                res.json({ success: true, fileId, msgId, message });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 6.1 局域网 IP <-> 用户名对照表管理
        router.get('/identity/ip-users', (req, res) => {
            const currentIp = this._getClientIp(req);
            const ipUsers = this.controller.getIpUsers();
            res.json({
                success: true,
                data: {
                    ipUsers,
                    currentIp,
                    currentUser: ipUsers[currentIp] || ''
                }
            });
        });

        router.post('/identity/ip-users', (req, res) => {
            const { ip, username } = req.body;
            try {
                const ipUsers = this.controller.setIpUser(ip, username);
                this._syncLocalOnlineUsers();
                res.json({ success: true, data: ipUsers });
            } catch (err) {
                res.status(400).json({ success: false, error: err.message });
            }
        });

        router.delete('/identity/ip-users/:ip', (req, res) => {
            try {
                const ipUsers = this.controller.removeIpUser(decodeURIComponent(req.params.ip));
                this._syncLocalOnlineUsers();
                res.json({ success: true, data: ipUsers });
            } catch (err) {
                res.status(500).json({ success: false, error: err.message });
            }
        });

        // 6.5. 触发跨网中继文件拉取
        router.post('/relay/pull', async (req, res) => {
            const { fileId, fileName } = req.body;
            if (!fileId || !fileName) {
                return res.status(400).json({ error: 'fileId and fileName are required' });
            }
            try {
                const result = await this.controller.relayService.requestFilePull(fileId, fileName);
                if (result && result.available && result.fullPath) {
                    this.controller.chatHistoryService.updateFileStatus(fileId, {
                        status: 'completed',
                        fullPath: result.fullPath
                    });
                }
                res.json({ success: true, ...result });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 6.6. 局域网中继下载特定文件
        router.get('/relay/file/:fileId', (req, res) => {
            const { fileId } = req.params;
            const fileInfo = this.controller.relayService.fileIndex.get(fileId);

            if (!fileInfo || !fileInfo.local || !fileInfo.fullPath) {
                return res.status(404).json({ error: '文件未就绪或未找到' });
            }

            if (!fs.existsSync(fileInfo.fullPath)) {
                return res.status(404).json({ error: '物理文件不存在' });
            }

            res.download(fileInfo.fullPath, fileInfo.fileName, (err) => {
                if (err && !res.headersSent) {
                    this.logger.error(`中继文件下载失败: ${fileInfo.fullPath}`, err);
                    res.status(500).json({ error: '下载失败' });
                }
            });
        });

        // 7. 获取状态
        router.get('/status', (req, res) => {
            res.json(this.controller.getStatus());
        });

        // 8. 传输控制
        router.post('/transfer/:fileId/pause', (req, res) => {
            const success = this.controller.pauseFileTransfer(req.params.fileId);
            res.json({ success });
        });

        router.post('/transfer/:fileId/resume', (req, res) => {
            const success = this.controller.resumeFileTransfer(req.params.fileId);
            res.json({ success });
        });

        router.post('/transfer/:fileId/cancel', (req, res) => {
            const success = this.controller.cancelFileTransfer(req.params.fileId);
            res.json({ success });
        });

        // 9. 打开文件/目录
        router.post('/open', async (req, res) => {
            const { path } = req.body;
            if (!path) return res.status(400).json({ error: 'Path is required' });
            const result = await this.controller.openPath(path);
            res.json(result);
        });

        router.post('/open-folder', async (req, res) => {
            const { path: targetPath } = req.body;
            if (!targetPath) return res.status(400).json({ error: 'Path is required' });
            const result = await this.controller.showInFolder(targetPath);
            res.json(result);
        });

        // 9.5 文件下载（供远程浏览器端下载已接收的文件）
        router.get('/download', (req, res) => {
            const filePath = req.query.path;
            if (!filePath) return res.status(400).json({ error: 'Path is required' });

            // 安全校验：仅允许下载 savePath（received/）目录内的文件，防止路径穿越
            const savePath = this.controller.fileTransferService.savePath;
            const resolvedSavePath = path.resolve(savePath);
            const resolvedFilePath = path.resolve(filePath);

            if (!resolvedFilePath.startsWith(resolvedSavePath + path.sep) && resolvedFilePath !== resolvedSavePath) {
                this.logger.warn(`Download rejected (path traversal attempt): ${filePath}`);
                return res.status(403).json({ error: '禁止访问该路径' });
            }

            if (!fs.existsSync(resolvedFilePath)) {
                return res.status(404).json({ error: '文件不存在或已被移动' });
            }

            const stat = fs.statSync(resolvedFilePath);
            if (!stat.isFile()) {
                return res.status(400).json({ error: '目标不是文件' });
            }

            const downloadName = req.query.name
                ? path.basename(String(req.query.name))
                : path.basename(resolvedFilePath);

            res.download(resolvedFilePath, downloadName, (err) => {
                if (err && !res.headersSent) {
                    this.logger.error(`Download failed: ${resolvedFilePath}`, err);
                    res.status(500).json({ error: '文件下载失败' });
                }
            });
        });

        router.get('/utils/select-folder', async (req, res) => {
            const result = await this.controller.selectFolder();
            res.json(result);
        });

        router.post('/sync/discover', (req, res) => {
            this.controller.triggerSyncDiscovery();
            res.json({ success: true, message: 'Discovery started' });
        });

        // ================= API Forwarding Routes =================

        // 10. 获取本地服务列表
        router.get('/services/local', (req, res) => {
            res.json({ success: true, data: this.controller.getLocalServices() });
        });

        // 11. 注册本地服务
        router.post('/services/local', (req, res) => {
            const { id, ...config } = req.body;
            if (!id) return res.status(400).json({ error: 'Service ID is required' });
            this.controller.registerService(id, config);
            res.json({ success: true });
        });

        // 11.5 删除本地服务
        router.delete('/services/local/:serviceId', (req, res) => {
            const { serviceId } = req.params;
            try {
                this.controller.unregisterService(serviceId);
                res.json({ success: true });
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        // 12. 查询对端服务 (触发串口查询，同步等待结果返回)
        router.post('/services/remote/query', async (req, res) => {
            try {
                const filter = req.body;
                const services = await this.controller.queryRemoteServices(filter);
                // 直接返回查询结果，前端无需盲目轮询
                res.json({ success: true, data: services || [] });
            } catch (err) {
                // 超时或串口未连接时返回空列表而非 500，避免前端报错
                res.json({ success: true, data: [], message: err.message });
            }
        });

        // 13. 获取缓存的对端服务列表
        router.get('/services/remote', (req, res) => {
            res.json({ success: true, data: this.controller.getRemoteServices() });
        });

        // 14. 调用远程服务 (RPC 风格, 支持多级网络路径及单级服务名)
        router.post(['/services/remote/:serviceId/call', '/services/remote/:part1/:serviceId/call', '/services/remote/:part1/:part2/:serviceId/call'], async (req, res) => {
            try {
                let serviceId = req.params.serviceId;
                if (req.params.part2) {
                    serviceId = `${req.params.part1}/${req.params.part2}/${req.params.serviceId}`;
                } else if (req.params.part1) {
                    serviceId = `${req.params.part1}/${req.params.serviceId}`;
                }
                const params = req.body;

                const result = await this.controller.pullService(serviceId, params);

                // 尝试解析JSON响应
                try {
                    const jsonResult = JSON.parse(result);
                    res.json({ success: true, data: jsonResult });
                } catch (e) {
                    res.json({ success: true, data: result });
                }
            } catch (err) {
                res.status(500).json({ success: false, error: err.message });
            }
        });

        // 15. 网关模式 (Gateway Mode) - 透明转发
        // 支持 GET/POST 等所有方法，路径如: /api/proxy/daily_brief?date=2024

        // 透明返回结果的辅助函数
        const _transparentResponse = (res, result) => {
            try {
                const json = JSON.parse(result);
                res.json(json);
            } catch (e) {
                res.send(result);
            }
        };

        // 15. 全网统一网关与反向代理路由 (支持本地服务与跨网 [网络]/[节点]/[服务名] 寻址)
        const _resolveProxyTarget = (tail) => {
            const raw = (tail || '').replace(/^\/+/, '');
            if (!raw) return null;
            const parts = raw.split('/');

            const localServices = this.controller.getLocalServices();
            const remoteServices = this.controller.getRemoteServices();

            // 1. 优先匹配本地服务 ID (如 "ollama_api" 或 "system_info")
            const localMatch = localServices.find(s => s.id === parts[0]);
            if (localMatch) {
                return {
                    serviceId: parts[0],
                    subPath: parts.length > 1 ? ('/' + parts.slice(1).join('/')) : '/',
                    mode: localMatch.mode
                };
            }

            // 2. 优先匹配三段式跨网服务全限定名 (如 "A网/A1s/ollama_api")
            if (parts.length >= 3) {
                const fqdn = `${parts[0]}/${parts[1]}/${parts[2]}`;
                const remoteFqdn = remoteServices.find(s => s.globalId === fqdn);
                if (remoteFqdn) {
                    return {
                        serviceId: fqdn,
                        subPath: parts.length > 3 ? ('/' + parts.slice(3).join('/')) : '/',
                        mode: remoteFqdn.mode
                    };
                }
            }

            // 3. 匹配两段式跨网服务名 (如 "A网/ollama_api")
            if (parts.length >= 2) {
                const candidateGlobalId = `${parts[0]}/${parts[1]}`;
                const remote2 = remoteServices.find(s => s.globalId === candidateGlobalId || s.id === candidateGlobalId);
                if (remote2) {
                    return {
                        serviceId: remote2.globalId || candidateGlobalId,
                        subPath: parts.length > 2 ? ('/' + parts.slice(2).join('/')) : '/',
                        mode: remote2.mode
                    };
                }
            }

            // 4. 匹配远程短服务名 (如 remoteServices 中的 "ollama_api")
            const remoteShort = remoteServices.find(s => s.id === parts[0]);
            if (remoteShort) {
                return {
                    serviceId: remoteShort.globalId || parts[0],
                    subPath: parts.length > 1 ? ('/' + parts.slice(1).join('/')) : '/',
                    mode: remoteShort.mode
                };
            }

            // 5. 跨网兜底：三段以上视为 [网络]/[节点]/[服务名]，两段视为 [网络]/[服务名]
            if (parts.length >= 3) {
                return {
                    serviceId: `${parts[0]}/${parts[1]}/${parts[2]}`,
                    subPath: parts.length > 3 ? ('/' + parts.slice(3).join('/')) : '/',
                    mode: 'transparent'
                };
            }
            if (parts.length === 2) {
                return {
                    serviceId: `${parts[0]}/${parts[1]}`,
                    subPath: '/',
                    mode: 'transparent'
                };
            }

            return {
                serviceId: parts[0],
                subPath: '/',
                mode: 'exact'
            };
        };

        const _handleProxyRequest = async (req, res, tail) => {
            const target = _resolveProxyTarget(tail);
            if (!target || !target.serviceId) {
                return res.status(404).json({ error: '无效的服务代理请求路径' });
            }

            const { serviceId, subPath, mode } = target;

            // 拦截内网发出的健康探测请求
            if (req.headers['x-health-probe']) {
                const isLocal = this.controller.getLocalServices().some(s => s.id === serviceId);
                const isRemote = this.controller.getRemoteServices().some(s => s.id === serviceId || s.globalId === serviceId);
                if (isLocal || isRemote) {
                    return res.json({ status: 'ok', serviceId, available: true });
                } else {
                    return res.status(503).json({ error: 'Service Unavailable', serviceId, available: false });
                }
            }

            // 透明反代模式统一走 Binary-Safe 原始透传通道
            if (mode === 'transparent') {
                try {
                    const qIdx = req.originalUrl.indexOf('?');
                    const rawQuery = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
                    const rawUrl = `${subPath || '/'}${rawQuery}`;

                    let bodyBuffer = Buffer.alloc(0);
                    if (Buffer.isBuffer(req.body)) {
                        bodyBuffer = req.body;
                    } else if (typeof req.body === 'string') {
                        bodyBuffer = Buffer.from(req.body);
                    } else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
                        bodyBuffer = Buffer.from(JSON.stringify(req.body));
                    }

                    const result = await this.controller.pullTransparent(serviceId, {
                        method: req.method,
                        rawUrl,
                        headers: req.headers,
                        bodyBuffer
                    });

                    if (result.headers) {
                        for (const [k, v] of Object.entries(result.headers)) {
                            if (v !== undefined) res.setHeader(k, v);
                        }
                    }
                    return res.status(result.statusCode || 200).send(result.body);
                } catch (err) {
                    return res.status(502).json({ error: err.message });
                }
            }

            // Exact 模式
            let params = {};
            if (Object.keys(req.query).length > 0) {
                params = { ...req.query };
            }
            if (req.body && Object.keys(req.body).length > 0) {
                params = { ...params, ...req.body };
            }

            try {
                const result = await this.controller.pullService(serviceId, params);
                _transparentResponse(res, result);
            } catch (err) {
                res.status(502).send({ error: err.message });
            }
        };

        // 15a. 精确模式及单级路由
        router.all('/proxy/:serviceId', (req, res) => {
            _handleProxyRequest(req, res, req.params.serviceId);
        });

        // 15b. 多级路径路由 (网关模式、跨网路由)
        router.all('/proxy/:serviceId/*', (req, res) => {
            const tail = req.params.serviceId + '/' + req.params[0];
            _handleProxyRequest(req, res, tail);
        });

        // 15c. 透明反代虚拟端口管理 API (Virtual Port)
        router.get('/services/virtual-ports', (req, res) => {
            try {
                res.json({ success: true, data: this.controller.getVirtualPorts() });
            } catch (err) {
                res.status(500).json({ success: false, error: err.message });
            }
        });

        router.post('/services/virtual-ports/start', (req, res) => {
            try {
                const { port, serviceId, host, timeout, type } = req.body;
                this.controller.startVirtualPort({ port, serviceId, host, timeout, type });
                res.json({ success: true, data: this.controller.getVirtualPorts() });
            } catch (err) {
                res.status(400).json({ success: false, error: err.message });
            }
        });

        router.post('/services/virtual-ports/stop', (req, res) => {
            try {
                const { port } = req.body;
                this.controller.stopVirtualPort(port);
                res.json({ success: true, data: this.controller.getVirtualPorts() });
            } catch (err) {
                res.status(400).json({ success: false, error: err.message });
            }
        });

        // 16. TCP 端口转发隧道状态查询 API
        router.get('/tunnel/status', (req, res) => {
            try {
                res.json(this.controller.getTunnelStatus());
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });

        this.app.use('/api', router);
    }

    _syncLocalOnlineUsers() {
        const byIp = new Map();
        const ipUsers = this.controller.getIpUsers();
        this.wss.clients.forEach((client) => {
            if (client.readyState !== WebSocket.OPEN || !client._clientMeta) return;
            const { ip, nickname, explicitNickname } = client._clientMeta;
            const resolved = explicitNickname ? (nickname || '') : (nickname || ipUsers[ip] || '');
            const existing = byIp.get(ip);
            if (!existing || (!existing.nickname && resolved)) {
                byIp.set(ip, { ip, nickname: resolved });
            }
        });
        this.controller.updateLocalOnlineUsers(Array.from(byIp.values()));
    }

    _setupWebSockets() {
        this.wss.on('connection', (ws, req) => {
            this.logger.info('New WebSocket client connected');
            const { ip: clientIp, isLoopback } = this._resolveClientIpInfo(req);
            const boundNickname = this.controller.getIpUsers()[clientIp] || '';
            ws._clientMeta = {
                id: `ws_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                ip: clientIp,
                isLoopback,
                nickname: boundNickname,
                explicitNickname: false
            };

            // 发送初始状态、本客户端身份及全网在线列表
            ws.send(JSON.stringify({
                type: 'status',
                data: this.controller.getStatus()
            }));
            ws.send(JSON.stringify({
                type: 'client_identity',
                data: {
                    ip: clientIp,
                    nodeId: this.controller.routeEngine?.identity?.nodeId || '',
                    nickname: boundNickname
                }
            }));
            ws.send(JSON.stringify({
                type: 'presence',
                data: this.controller.getPresenceSnapshot()
            }));

            this._syncLocalOnlineUsers();

            ws.on('message', (raw) => {
                try {
                    const msg = JSON.parse(raw.toString());
                    if (msg && msg.type === 'presence_update') {
                        const nextNick = typeof msg.nickname === 'string' ? msg.nickname.trim() : '';
                        const currentClientIp = ws._clientMeta.ip;
                        ws._clientMeta.explicitNickname = true;
                        ws._clientMeta.nickname = nextNick;
                        if (!nextNick && currentClientIp && this.controller.ipUsers.has(currentClientIp)) {
                            this.controller.removeIpUser(currentClientIp);
                        } else if (nextNick && currentClientIp) {
                            this.controller.resolveUsername(currentClientIp, nextNick);
                        }
                        this._syncLocalOnlineUsers();
                    }
                } catch (err) {
                    // 忽略非 JSON 或无效心跳消息
                }
            });

            ws.on('close', () => {
                this.logger.info('WebSocket client disconnected');
                this._syncLocalOnlineUsers();
            });
        });

        // 监听 HTTP Server Upgrade 事件以分流 Vite HMR、/relay 与业务 WebSocket 连接
        this.server.on('upgrade', (request, socket, head) => {
            if (request.headers['sec-websocket-protocol'] === 'vite-hmr') {
                return;
            }
            const pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname;

            if (pathname === '/relay') {
                const relayWsServer = new WebSocket.Server({ noServer: true });
                relayWsServer.handleUpgrade(request, socket, head, (ws) => {
                    this.controller.relayService.handlePeerConnection(ws);
                });
            } else {
                this.wss.handleUpgrade(request, socket, head, (ws) => {
                    this.wss.emit('connection', ws, request);
                });
            }
        });
    }

    _broadcast(type, data) {
        const message = JSON.stringify({ type, data });
        this.wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    _bindEvents() {
        // 监听 Controller 事件并广播
        this.controller.on('status', (status) => {
            this._broadcast('status', status);
        });

        this.controller.on('chat', (msg) => {
            this._broadcast('chat', msg);
        });

        this.controller.on('chat_file', (msg) => {
            this._broadcast('chat_file', msg);
        });

        this.controller.on('chat_delete', (data) => {
            this._broadcast('chat_delete', data);
        });

        this.controller.on('chat_clear', (data) => {
            this._broadcast('chat_clear', data);
        });

        this.controller.on('presence', (snapshot) => {
            this._broadcast('presence', snapshot);
        });

        this.controller.on('local_ip_changed', (newIp) => {
            let affected = false;
            const resolvedIp = newIp || '127.0.0.1';
            const ipUsers = this.controller.getIpUsers();
            this.wss.clients.forEach((client) => {
                if (client.readyState !== WebSocket.OPEN || !client._clientMeta?.isLoopback) return;
                affected = true;
                client._clientMeta.ip = resolvedIp;
                const resolvedNick = client._clientMeta.explicitNickname
                    ? (client._clientMeta.nickname || '')
                    : (client._clientMeta.nickname || ipUsers[resolvedIp] || '');
                client.send(JSON.stringify({
                    type: 'client_identity',
                    data: {
                        ip: resolvedIp,
                        nodeId: this.controller.routeEngine?.identity?.nodeId || '',
                        nickname: resolvedNick
                    }
                }));
            });
            if (affected) {
                this._syncLocalOnlineUsers();
            }
        });

        this.controller.on('file_notify', (data) => {
            this._broadcast('file_notify', data);
        });

        this.controller.on('pong', (data) => {
            this._broadcast('pong', data);
        });

        this.controller.on('progress', (data) => {
            this._broadcast('progress', data);
        });

        this.controller.on('complete', (data) => {
            this._broadcast('complete', data);
        });

        this.controller.on('status-msg', (log) => {
            this._broadcast('log', log);
        });

        this.controller.on('remote_services', (services) => {
            this._broadcast('remote_services', services);
        });

        // 捕获错误，防止进程崩溃
        this.controller.on('error', (err) => {
            this.logger.error(`Controller Error: ${err.message}`);
            this._broadcast('error', { fileId: err.fileId, message: err.message });
        });

        this.controller.on('system_message', (msg) => {
            // Broadcast as specific type
            this._broadcast('system_message', { message: msg });
        });

        this.controller.on('cancelled', (data) => {
            this._broadcast('cancelled', data);
        });

        this.controller.on('sync_discovery_update', (shares) => {
            this._broadcast('sync_discovery', shares);
        });

        // 定期广播状态 (每秒)
        setInterval(() => {
            this._broadcast('status', this.controller.getStatus());
        }, 1000);
    }

    async start() {
        if (this.devMode) {
            const webDir = path.join(__dirname, '..', 'web');
            const webRequire = createRequire(path.join(webDir, 'package.json'));
            const { createServer } = webRequire('vite');
            this.viteServer = await createServer({
                root: webDir,
                configFile: path.join(webDir, 'vite.config.js'),
                appType: 'spa',
                server: {
                    middlewareMode: true,
                    hmr: {
                        server: this.server
                    }
                }
            });
            this.app.use(this.viteServer.middlewares);
            this.logger.info(`开发模式：已内嵌挂载 Vite HMR 中间件 (${webDir})`);
        } else if (this._servingStatic) {
            // 生产模式 SPA 兜底：所有未匹配的路由返回 index.html（支持前端路由）
            const distPath = path.join(__dirname, '..', 'web', 'dist');
            this.app.get('*', (req, res) => {
                res.sendFile(path.join(distPath, 'index.html'));
            });
        }

        await new Promise((resolve, reject) => {
            const onError = (err) => {
                this.server.off('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                this.server.off('error', onError);
                this.logger.info(`API Server running on http://localhost:${this.port}`);
                resolve();
            };
            this.server.once('error', onError);
            this.server.once('listening', onListening);
            this.server.listen(this.port);
        });
    }

    async stop() {
        if (this.viteServer) {
            try {
                await this.viteServer.close();
            } catch (err) {
                this.logger.warn(`关闭 Vite 开发服务失败: ${err.message}`);
            }
            this.viteServer = null;
        }
        await new Promise((resolve) => {
            if (!this.server || !this.server.listening) {
                return resolve();
            }
            this.server.close(() => resolve());
        });
    }
}

module.exports = ApiServer;
