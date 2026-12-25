/**
 * AppController.js
 * 接口层：统一管理核心组件，为 CLI/Web 提供 API
 */

const EventEmitter = require('events');
const SerialBridge = require('../transport/SerialBridge');
const PacketScheduler = require('../transport/PacketScheduler');
const ServiceManager = require('../services/ServiceManager');
const MessageService = require('../services/MessageService');
const SystemService = require('../services/SystemService');
const FileTransferService = require('../services/FileTransferService');
const HttpProxyService = require('../services/HttpProxyService');
const FileSyncService = require('../services/FileSyncService');
const RelayService = require('../services/RelayService');
const TunnelService = require('../services/TunnelService');
const ChatHistoryService = require('../services/ChatHistoryService');
const RouteEngine = require('../router/RouteEngine');
const RoutePacket = require('../router/RoutePacket');
const { logger } = require('../../utils/logger');
const { getSafeHostname, detectLocalLanIp, setConfiguredLocalIp, getLocalLanIp } = require('../../utils/osUtils');
const { computeFileMd5 } = require('../../utils/fileUtils');
const appLogger = logger.create('App');

/**
 * 生成 8 位字母加数字真 ID (混合小写字母与数字，不含下划线)
 */
function generateNodeId() {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const numbers = '0123456789';
    const all = letters + numbers;
    let id = '';
    while (true) {
        id = '';
        for (let i = 0; i < 8; i++) {
            id += all.charAt(Math.floor(Math.random() * all.length));
        }
        // 保证既包含字母又包含数字
        if (/[a-z]/.test(id) && /[0-9]/.test(id)) {
            break;
        }
    }
    return id;
}

class AppController extends EventEmitter {
    constructor(options = {}) {
        super();

        // 初始化核心组件
        this.bridge = new SerialBridge(options.bridgeOptions);
        this.scheduler = new PacketScheduler(this.bridge);

        // 初始化服务层
        this.serviceManager = new ServiceManager(this.scheduler);
        this.messageService = new MessageService();
        this.systemService = new SystemService();
        this.fileTransferService = new FileTransferService({
            reliableTransport: this.bridge.enableARQ // ARQ 模式下禁用应用层重传
        });
        this.httpProxyService = new HttpProxyService();
        this.fileSyncService = new FileSyncService();
        this.relayService = new RelayService();
        this.tunnelService = new TunnelService();
        this.chatHistoryService = new ChatHistoryService();

        // 在线节点与用户状态缓存
        this.localOnlineUsers = [];
        this.remotePresence = new Map();
        this.presenceTimer = null;

        // 初始化网络层统一路由引擎
        this.routeEngine = new RouteEngine();

        // 注册服务
        this.serviceManager.register(this.messageService);
        this.serviceManager.register(this.systemService);
        this.serviceManager.register(this.fileTransferService);
        this.serviceManager.register(this.httpProxyService);
        this.serviceManager.register(this.fileSyncService);
        this.serviceManager.register(this.relayService);
        this.serviceManager.register(this.tunnelService);

        // 注入依赖
        this.fileSyncService.setScheduler(this.scheduler);
        this.fileSyncService.setFileTransferService(this.fileTransferService);

        // 绑定事件
        this._setupListeners();
    }

    _setupListeners() {
        // 初始化服务配置
        const config = require('config');
        // Cache runtime config for status reporting
        this.runtimeConfig = JSON.parse(JSON.stringify(config));

        this.httpProxyService.loadServicesFromConfig(config, false);

        if (config.has('transfer')) {
            this.fileTransferService.setConfig(config.get('transfer'));
        }

        if (config.has('syncTasks')) {
            this.fileSyncService.updateTasks(config.get('syncTasks'));
        }

        // 初始化底层真 ID (8位字母加数字，不含下划线)
        let nodeId = config.has('identity.nodeId') ? config.get('identity.nodeId') : null;
        if (!nodeId || !/^[a-z0-9]{8}$/.test(nodeId) || !/[a-z]/.test(nodeId) || !/[0-9]/.test(nodeId)) {
            nodeId = generateNodeId();
            try {
                const fs = require('fs');
                const path = require('path');
                const configPath = path.join(process.cwd(), 'config', 'default.json');
                if (fs.existsSync(configPath)) {
                    const cur = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                    if (!cur.identity) cur.identity = {};
                    cur.identity.nodeId = nodeId;
                    fs.writeFileSync(configPath, JSON.stringify(cur, null, 2), 'utf8');
                    appLogger.info(`[身份] 首次生成并固化本机底层真 ID: ${nodeId}`);
                }
            } catch (err) {
                appLogger.warn('Failed to persist nodeId to config file:', err.message);
            }
        }

        // 初始化 IP <-> 用户名对照表
        this.ipUsers = new Map();
        if (config.has('identity.ipUsers')) {
            const savedIpUsers = config.get('identity.ipUsers');
            if (savedIpUsers && typeof savedIpUsers === 'object') {
                for (const [ip, username] of Object.entries(savedIpUsers)) {
                    if (ip && username) this.ipUsers.set(this.normalizeIp(ip), String(username));
                }
            }
        }

        // 初始化手动配置的本机局域网 IP（留空则自动探测）
        const configuredLocalIp = config.has('identity.localIp') ? String(config.get('identity.localIp') || '').trim() : '';
        setConfiguredLocalIp(configuredLocalIp);

        // 初始化身份和中继配置（若未配置网络名，则基于 nodeId 自动派生，避免人为错配）
        let network = config.has('identity.network') ? config.get('identity.network') : '';
        if (!network) {
            network = `net-${nodeId}`;
        }
        const defaultIdentity = {
            nodeId,
            nodeName: config.has('identity.nodeName') ? config.get('identity.nodeName') : getSafeHostname(),
            network
        };
        this.messageService.setIdentity(defaultIdentity);
        this.messageService.setRouteEngine(this.routeEngine);
        this.relayService.setIdentity(defaultIdentity);
        this.relayService.setFileTransferService(this.fileTransferService);
        this.chatHistoryService.restoreFileIndex(this.relayService);
        this.tunnelService.setIdentity(defaultIdentity);
        this.tunnelService.setRouteEngine(this.routeEngine);
        this.tunnelService.setServiceResolver((serviceId) => this.httpProxyService.getTcpServiceTarget(serviceId));
        this.routeEngine.setIdentity(defaultIdentity);
        this.httpProxyService.setIdentity(defaultIdentity);
        this.httpProxyService.setRouteEngine(this.routeEngine);
        this.httpProxyService.setTunnelService(this.tunnelService);
        this.httpProxyService.loadVirtualPortsFromConfig(config);
        this.httpProxyService.on('remote_services_updated', (services) => {
            this.emit('remote_services', services);
        });

        // 注册物理串口链路到路由引擎
        this.routeEngine.registerLink('serial', {
            type: 'serial',
            send: (packet, priority = 1) => {
                const body = packet.toBuffer();
                this.scheduler.enqueue(packet.type, packet.seq, body, priority);
                return true;
            },
            isReady: () => this.bridge.isConnected && this.bridge.linkReady
        });

        // 监听路由引擎交付给本机的报文
        this.routeEngine.on('local_packet', (packet) => {
            const frame = {
                type: packet.type,
                seq: packet.seq,
                body: packet.payload,
                route: packet,
                fromLinkId: packet.fromLinkId || null
            };
            this.serviceManager.handleFrame(frame);
        });

        // 绑定 RelayService 到 RouteEngine
        this.relayService.setRouteEngine(this.routeEngine);

        if (config.has('relay.peers')) {
            this.relayService.setPeers(config.get('relay.peers'));
        } else if (config.has('relay.peerUrl')) {
            this.relayService.setPeerUrl(config.get('relay.peerUrl'));
        }

        // 监听 Bridge 状态
        this.bridge.on('open', () => {
            this.emit('status', this.getStatus());
            // 连接成功后自动广播服务发现查询
            setTimeout(() => {
                this.fileSyncService.broadcastDiscovery();
                this.httpProxyService.broadcastDiscovery(); // Also ensure HTTP proxy discovers services
            }, 1000);
        });
        this.bridge.on('close', () => this.emit('status', this.getStatus()));
        this.bridge.on('error', (err) => this.emit('error', err));
        this.bridge.on('status-message', (msg) => this.emit('system_message', `[串口] ${msg}`));

        // 心跳联动：对端离线/上线
        this.bridge.on('linkLost', () => {
            appLogger.warn('[心跳] 对端离线，清空远程服务缓存并回收活跃隧道会话');
            this.httpProxyService.clearRemoteServices();
            this.tunnelService.closeAllSessions();
            let presenceChanged = false;
            for (const [nid, info] of this.remotePresence.entries()) {
                if (info.fromLinkId === 'serial') {
                    this.remotePresence.delete(nid);
                    presenceChanged = true;
                }
            }
            if (presenceChanged) {
                this.emit('presence', this.getPresenceSnapshot());
            }
            this.emit('status', this.getStatus());
        });
        this.bridge.on('linkReady', () => {
            appLogger.info('[心跳] 对端上线，触发服务发现');
            // 延迟触发，等待对端初始化完成
            setTimeout(() => {
                this.httpProxyService.broadcastDiscovery();
                this.fileSyncService.broadcastDiscovery();
                this.broadcastPresence();
            }, 1000);
            this.emit('status', this.getStatus());
        });

        // 路由链路变更时清理已断开链路对应的远端在线状态
        this.routeEngine.on('links_changed', () => {
            let presenceChanged = false;
            for (const [nid, info] of this.remotePresence.entries()) {
                if (info.fromLinkId && !this.routeEngine.links.has(info.fromLinkId)) {
                    this.remotePresence.delete(nid);
                    presenceChanged = true;
                }
            }
            if (presenceChanged) {
                this.emit('presence', this.getPresenceSnapshot());
            }
        });

        // 监听收到数据帧 -> 分发给服务
        this.bridge.on('frame', (frame) => {
            // 优先检查是否为 RoutePacket 网络层报文
            if (RoutePacket.isRoutePacketBuffer(frame.body)) {
                const routePacket = RoutePacket.fromBuffer(frame.body);
                if (routePacket) {
                    this.routeEngine.handleIncomingPacket(routePacket, 'serial');
                    this.emit('frame', frame);
                    return;
                }
            }

            // 传统 Raw 帧向后兼容兜底分发
            this.serviceManager.handleFrame(frame);
            // 依然抛出 frame 事件供 CLI 调试显示
            this.emit('frame', frame);
        });

        // 监听业务事件
        this.messageService.on('message', (msg) => {
            const saved = this.chatHistoryService.addMessage({
                id: msg.msgId || msg.id,
                type: 'text',
                text: msg.text,
                sender: msg.sender,
                timestamp: msg.timestamp || Date.now()
            });
            if (saved) {
                this.emit('chat', saved);
            }
            // 传统模式下转发串口聊天消息到中继（路由模式下由 RouteEngine 自动处理泛洪）
            if (!this.routeEngine && this.relayService && saved) {
                this.relayService.forwardToRelay('serial', {
                    type: 'chat',
                    msgId: msg.msgId,
                    sender: msg.sender,
                    content: msg.text
                });
            }
        });

        this.messageService.on('message_delete', ({ msgId, nodeId }) => {
            const msg = this.chatHistoryService.getById(msgId);
            if (msg && (!msg.sender?.nodeId || msg.sender.nodeId === nodeId)) {
                if (this.chatHistoryService.softDelete(msgId)) {
                    this.emit('chat_delete', { msgId });
                }
            }
        });

        this.messageService.on('presence', (data) => {
            if (!data || !data.nodeId) return;
            this.remotePresence.set(data.nodeId, {
                nodeId: data.nodeId,
                nodeName: data.nodeName || data.nodeId,
                network: data.network || '',
                users: Array.isArray(data.users) ? data.users : [],
                lastSeen: Date.now(),
                fromLinkId: data.fromLinkId || null
            });
            this.emit('presence', this.getPresenceSnapshot());
        });

        this.systemService.on('pong', (data) => {
            this.emit('pong', data);
        });

        // 监听中继事件
        this.relayService.on('relay_chat', (msg) => {
            const saved = this.chatHistoryService.addMessage({
                id: msg.msgId || msg.id,
                type: 'text',
                text: msg.text,
                sender: msg.sender,
                timestamp: msg.timestamp || Date.now()
            });
            if (saved) {
                this.emit('chat', saved);
            }
        });

        this.relayService.on('relay_file_notify', (data) => {
            const localHit = this.relayService._findLocalFile(data.fileId, data.fileName);
            const saved = this.chatHistoryService.addMessage({
                id: data.msgId || `notify_${data.fileId}_${Date.now()}`,
                type: 'file',
                text: data.fileName,
                transferId: data.fileId,
                fileMeta: {
                    fileId: data.fileId,
                    fileName: data.fileName,
                    fileSize: data.fileSize,
                    fullPath: localHit || null,
                    status: localHit ? 'completed' : 'relay_available',
                    direction: 'receive'
                },
                sender: data.sender,
                timestamp: Date.now()
            });
            if (saved) {
                this.emit('file_notify', {
                    ...data,
                    id: saved.id,
                    msgId: saved.id,
                    fileMeta: saved.fileMeta,
                    timestamp: saved.timestamp
                });
            }
        });

        this.relayService.on('relay_send_file', (data) => {
            this.fileTransferService.sendFile(data.fullPath, 2, {}, data.fileId)
                .catch(err => {
                    appLogger.error(`[中继] 发送串口中继文件失败: ${err.message}`);
                });
        });

        this.relayService.on('relay_pull_complete', (data) => {
            this.chatHistoryService.updateFileStatus(data.fileId, {
                status: 'completed',
                fullPath: data.fullPath
            });
            this.emit('complete', {
                fileId: data.fileId,
                type: 'receive',
                file: data.fileName,
                fullPath: data.fullPath
            });
        });

        this.relayService.on('relay_pull_failed', (data) => {
            this.emit('error', {
                fileId: data.fileId,
                message: data.error
            });
        });

        this.relayService.on('relay_pull_cancelled', (data) => {
            appLogger.info(`Relay pull cancelled: ${data.fileId}`);
            this.emit('cancelled', data);
        });

        this.relayService.on('relay_progress', (data) => {
            this.emit('progress', data);
        });

        this.relayService.on('relay_status', (status) => {
            this.emit('status', this.getStatus());
        });

        this.relayService.on('peer_ready', () => {
            setTimeout(() => {
                this.httpProxyService.broadcastLocalServices();
                this.httpProxyService.broadcastDiscovery();
                this.broadcastPresence();
            }, 500);
        });

        // 30s 低频在线状态保活与 90s 过期清理
        if (!this.presenceTimer) {
            this.presenceTimer = setInterval(() => {
                this.broadcastPresence();
                const now = Date.now();
                let pruned = false;
                for (const [nid, info] of this.remotePresence.entries()) {
                    if (now - info.lastSeen > 90000) {
                        this.remotePresence.delete(nid);
                        pruned = true;
                    }
                }
                if (pruned) {
                    this.emit('presence', this.getPresenceSnapshot());
                }
            }, 30000);
        }

        // 监听文件传输事件
        this.fileTransferService.on('progress', (data) => {
            this.emit('progress', data);
        });

        this.fileTransferService.on('complete', (data) => {
            this.chatHistoryService.updateFileStatus(data.fileId, {
                status: 'completed',
                fullPath: data.fullPath
            });
            this.emit('complete', data);
            if (data.type === 'receive') {
                // 通知中继服务文件已就绪以回应拉取
                this.relayService.onFileReceived(data.fileId, data.file, data.fullPath);
            }
        });

        this.fileTransferService.on('error', (err) => {
            this.emit('error', err);
        });

        this.fileTransferService.on('cancelled', (data) => {
            appLogger.info(`Transfer cancelled: ${data.fileId}`);
            this.emit('cancelled', data);
        });

        this.fileTransferService.on('system_log', (msg) => {
            this.emit('status-msg', {
                timestamp: Date.now(),
                level: 'info',
                tag: 'SYNC',
                message: msg
            });
        });

        // 监听同步日志
        this.fileSyncService.on('log', (log) => {
            this.emit('status-msg', log); // 给 ApiServer 广播
        });

        this.fileSyncService.on('discovery_update', (shares) => {
            this.emit('sync_discovery_update', shares);
        });
    }

    /**
     * 连接串口
     */
    async connect(port, options = {}) {
        try {
            // 如果 options 是数字，说明传入的是波特率，为了兼容性，将其包装为对象
            const finalOptions = typeof options === 'number' ? { baudRate: options } : options;
            await this.bridge.connect(port, finalOptions);
            return true;
        } catch (err) {
            throw err;
        }
    }

    /**
     * 断开连接
     */
    async disconnect() {
        await this.bridge.disconnect();
    }

    /**
     * 列出可用串口
     */
    async listPorts() {
        return await this.bridge.constructor.listPorts();
    }

    /**
     * 保存并应用系统配置
     */
    setSystemConfig(config) {
        // 1. 应用运行时传输配置
        if (config.transfer) {
            this.fileTransferService.setConfig(config.transfer);
        }

        // 2. 运行时热更新: 串口配置 (重连策略等)
        if (config.serial) {
            this.bridge.setConfig(config.serial);
        }

        // 热更新同步任务
        if (config.syncTasks) {
            this.fileSyncService.updateTasks(config.syncTasks);
        }

        // 热更新身份和中继配置
        let localIpChanged = false;
        let nextLocalIpValue;
        if (config.identity) {
            if (config.identity.localIp !== undefined) {
                nextLocalIpValue = String(config.identity.localIp || '').trim();
                const prevEffectiveIp = getLocalLanIp();
                setConfiguredLocalIp(nextLocalIpValue);
                localIpChanged = getLocalLanIp() !== prevEffectiveIp;
            }
            this.messageService.setIdentity(config.identity);
            this.relayService.setIdentity(config.identity);
            this.routeEngine.setIdentity(config.identity);
            this.httpProxyService.setIdentity(config.identity);
            this.tunnelService.setIdentity(config.identity);
        }
        if (config.relay) {
            if (config.relay.peers !== undefined) {
                this.relayService.setPeers(config.relay.peers);
            } else if (config.relay.peerUrl !== undefined) {
                this.relayService.setPeerUrl(config.relay.peerUrl);
            }
        }

        // 3. 运行时热更新: 系统选项
        if (config.system) {
            // Service Discovery
            if (config.system.serviceDiscovery !== undefined) {
                this.httpProxyService.setAutoDiscovery(config.system.serviceDiscovery);
            }
            // Log Level
            if (config.system.logLevel !== undefined) {
                try {
                    const { logger } = require('../../utils/logger');
                    logger.level = config.system.logLevel;
                    // Also update underlying transports
                    logger.transports.forEach(t => t.level = config.system.logLevel);
                    appLogger.info(`Log level changed to ${config.system.logLevel}`);
                } catch (e) {
                    // ignore
                }
            }
        }

        // 4. 持久化到 config/default.json
        try {
            const fs = require('fs');
            const path = require('path');
            const configPath = path.join(process.cwd(), 'config', 'default.json');
            // ... (keep reading and saving logic)
            // 读取现有配置，保留未修改的项
            let currentConfig = {};
            if (fs.existsSync(configPath)) {
                currentConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            }

            // 合并更新
            if (config.serial) {
                currentConfig.serial = { ...currentConfig.serial, ...config.serial };
            }
            if (config.transfer) {
                currentConfig.transfer = { ...currentConfig.transfer, ...config.transfer };
            }
            if (config.syncTasks) {
                currentConfig.syncTasks = config.syncTasks;
            }
            if (config.identity) {
                const preservedNodeId = currentConfig.identity?.nodeId;
                const preservedNetwork = currentConfig.identity?.network;
                currentConfig.identity = { ...currentConfig.identity, ...config.identity };
                // 确保不可变的 8 位真 ID 不会被前端意外抹除
                if (preservedNodeId && (!currentConfig.identity.nodeId || !/^[a-z0-9]{8}$/.test(currentConfig.identity.nodeId))) {
                    currentConfig.identity.nodeId = preservedNodeId;
                }
                // 确保自动派生的网络域标识不会被空值覆写
                if (!currentConfig.identity.network) {
                    currentConfig.identity.network = preservedNetwork || (currentConfig.identity.nodeId ? `net-${currentConfig.identity.nodeId}` : '');
                }
                if (nextLocalIpValue !== undefined) {
                    currentConfig.identity.localIp = nextLocalIpValue;
                }
            }
            if (config.relay) {
                currentConfig.relay = { ...currentConfig.relay, ...config.relay };
            }
            if (config.system) {
                // Map UI system config to actual file config structure
                if (config.system.serviceDiscovery !== undefined) {
                    if (!currentConfig.services) currentConfig.services = {};
                    currentConfig.services.autoRegister = config.system.serviceDiscovery;
                }
                if (config.system.logLevel !== undefined) {
                    if (!currentConfig.logging) currentConfig.logging = {};
                    currentConfig.logging.level = config.system.logLevel;
                }
                if (config.system.apiPort !== undefined) {
                    if (!currentConfig.server) currentConfig.server = {};
                    currentConfig.server.port = config.system.apiPort;
                }
                if (config.system.webPort !== undefined) {
                    if (!currentConfig.web) currentConfig.web = {};
                    currentConfig.web.port = config.system.webPort;
                }

                // Save Heartbeat to file (under system or serial? let's save to serial as per file buffer inspection earlier)
                // Actually inspection showed 'serial.heartbeatInterval'. 
                // Let's ensure we save heartbeat params deeply to serial section if they are passed in system config from UI
                if (config.system.heartbeatInterval !== undefined || config.system.heartbeatTimeout !== undefined) {
                    if (!currentConfig.serial) currentConfig.serial = {};
                    if (config.system.heartbeatInterval !== undefined) currentConfig.serial.heartbeatInterval = config.system.heartbeatInterval;
                    if (config.system.heartbeatTimeout !== undefined) currentConfig.serial.heartbeatTimeout = config.system.heartbeatTimeout;
                }
            }

            // 写入文件
            fs.writeFileSync(configPath, JSON.stringify(currentConfig, null, 2));
            appLogger.info('System config saved to default.json');
            if (localIpChanged) {
                this.emit('local_ip_changed', getLocalLanIp());
                try {
                    this.httpProxyService.broadcastLocalServices();
                } catch (err) {
                    appLogger.debug(`广播本地服务 IP 变更失败: ${err.message}`);
                }
            }
            return true;
        } catch (err) {
            appLogger.error('Failed to save config:', err);
            throw err;
        }
    }

    /**
     * 发送聊天消息 (P1)
     */
    sendChat(text, senderOverride = {}) {
        const payload = this.messageService.sendMessage(text, senderOverride);
        // 传统模式回退转发（路由模式下 sendMessage 已通过 RouteEngine 广播）
        if (!this.routeEngine && this.relayService) {
            this.relayService.forwardToRelay('local', payload);
        }
        const saved = this.chatHistoryService.addMessage({
            id: payload.msgId,
            type: 'text',
            text: payload.content,
            sender: payload.sender,
            timestamp: payload.timestamp || Date.now()
        }) || {
            id: payload.msgId,
            type: 'text',
            text: payload.content,
            sender: payload.sender,
            timestamp: payload.timestamp || Date.now()
        };
        this.emit('chat', saved);
        return saved;
    }

    /**
     * 发送 Ping (P0)
     */
    sendPing() {
        this.systemService.sendPing();
    }

    /**
     * 发送文件并持久化记录（供 Web API 返回完整消息对象）
     */
    async sendFileWithRecord(filePath, nickname = '', clientIp = '') {
        const fs = require('fs');
        const path = require('path');
        const stats = fs.statSync(filePath);
        const fileName = path.basename(filePath);
        const md5 = await computeFileMd5(filePath);

        const senderInfo = {
            nickname,
            nodeName: this.relayService.identity.nodeName,
            nodeId: this.relayService.identity.nodeId,
            network: this.relayService.identity.network,
            ip: clientIp || ''
        };

        // 广播轻量级文件卡片（仅元数据 + MD5，不提前占用串口发送实体）
        let stagingPath = filePath;
        let notifyData = null;
        if (this.relayService) {
            stagingPath = this.relayService._promoteToStaging(md5, filePath);
            notifyData = this.relayService.broadcastFileNotify({
                fileId: md5,
                md5,
                fileName,
                fileSize: stats.size,
                fullPath: stagingPath,
                sender: senderInfo
            });
        }

        const msgId = (notifyData && notifyData.msgId) || `notify_${md5}_${Date.now()}`;
        const fileMeta = {
            fileId: md5,
            fileName,
            fileSize: stats.size,
            fullPath: stagingPath,
            status: 'completed',
            direction: 'send'
        };
        const saved = this.chatHistoryService.addMessage({
            id: msgId,
            type: 'file',
            text: fileName,
            transferId: md5,
            fileMeta,
            sender: senderInfo,
            timestamp: Date.now()
        }) || {
            id: msgId,
            type: 'file',
            text: fileName,
            transferId: md5,
            fileMeta,
            sender: senderInfo,
            timestamp: Date.now()
        };

        this.emit('chat_file', saved);
        return { fileId: md5, msgId, message: saved };
    }

    /**
     * 发送文件 (向后兼容 CLI，返回 md5)
     */
    async sendFile(filePath, nickname = '', clientIp = '') {
        const result = await this.sendFileWithRecord(filePath, nickname, clientIp);
        return result.fileId;
    }

    pauseFileTransfer(fileId) {
        return this.fileTransferService.pause(fileId);
    }

    resumeFileTransfer(fileId) {
        return this.fileTransferService.resume(fileId);
    }

    cancelFileTransfer(fileId) {
        if (this.relayService && this.relayService.cancelPull(fileId)) {
            return true;
        }
        return this.fileTransferService.cancel(fileId);
    }

    /**
     * 模拟发送大文件 (P2) - 仅用于测试调度器
     * 生成 N 个 1KB 的包
     */
    simulateFileTransfer(count = 100) {
        const chunkSize = 1024;
        const dummyData = Buffer.alloc(chunkSize).fill('F');

        console.log(`[Controller] Start queuing ${count} chunks...`);
        for (let i = 0; i < count; i++) {
            // Type 0x22 = FILE_CHUNK, P2
            this.scheduler.enqueue(0x22, i, dummyData, 2);
        }
    }

    /**
     * 获取系统状态
     */
    /**
     * 打开文件或目录
     */
    openPath(targetPath) {
        const fs = require('fs');
        if (!fs.existsSync(targetPath)) {
            appLogger.error(`Path does not exist: ${targetPath}`);
            return { success: false, error: '文件或目录不存在' };
        }

        const { exec } = require('child_process');
        let command;
        if (process.platform === 'win32') {
            command = `start "" "${targetPath}"`;
        } else if (process.platform === 'darwin') {
            command = `open "${targetPath}"`;
        } else {
            command = `xdg-open "${targetPath}"`;
        }

        return new Promise((resolve) => {
            exec(command, (err) => {
                if (err) {
                    // Windows 'start' can sometimes return errors even if it works, 
                    // but usually 0 is success. 
                    appLogger.error(`Failed to open path: ${targetPath}`, err);
                    resolve({ success: false, error: '无法打开文件，请检查系统关联程序' });
                } else {
                    resolve({ success: true });
                }
            });
        });
    }

    /**
     * 在文件夹中显示并选中文件
     */
    showInFolder(targetPath) {
        const fs = require('fs');
        if (!fs.existsSync(targetPath)) {
            appLogger.error(`Path does not exist: ${targetPath}`);
            return { success: false, error: '文件不存在' };
        }

        const { exec } = require('child_process');
        const path = require('path');
        let command;

        if (process.platform === 'win32') {
            // Windows: 使用 explorer /select
            command = `explorer.exe /select,"${targetPath}"`;
        } else if (process.platform === 'darwin') {
            // macOS: 使用 open -R
            command = `open -R "${targetPath}"`;
        } else {
            // Linux: 通常只是打开父目录
            command = `xdg-open "${path.dirname(targetPath)}"`;
        }

        return new Promise((resolve) => {
            exec(command, (err) => {
                // explorer.exe /select often returns exit code 1 even on success
                if (err && (process.platform !== 'win32' || err.code !== 1)) {
                    appLogger.error(`Failed to show in folder: ${targetPath}`, err);
                    resolve({ success: false, error: '打开文件夹失败' });
                } else {
                    resolve({ success: true });
                }
            });
        });
    }

    /**
     * 打开系统文件夹选择对话框 (Windows 专用)
     */
    async selectFolder() {
        if (process.platform !== 'win32') {
            return { success: false, error: '目前仅支持 Windows 系统路径选择' };
        }

        const { exec } = require('child_process');
        // 使用 Shell.Application COM 对象，这种方式在 Windows 上更通用且不需要加载额外的程序集
        const psCommand = `
            $app = New-Object -ComObject Shell.Application;
            $folder = $app.BrowseForFolder(0, 'SerialSync: 请选择同步目录', 0);
            if ($folder) { $folder.Self.Path }
        `.replace(/\n/g, ' ').trim();

        const fullCommand = `powershell -NoProfile -Command "${psCommand}"`;
        appLogger.info('Opening system folder dialog via PowerShell...');

        return new Promise((resolve) => {
            exec(fullCommand, (error, stdout, stderr) => {
                if (error) {
                    appLogger.error('PowerShell folder dialog error:', error);
                    resolve({ success: false, error: '调用系统对话框失败' });
                } else {
                    const selectedPath = stdout.trim();
                    if (selectedPath) {
                        appLogger.info(`Folder selected: ${selectedPath}`);
                        resolve({ success: true, path: selectedPath });
                    } else {
                        appLogger.info('Folder selection cancelled by user');
                        resolve({ success: false, cancelled: true });
                    }
                }
            });
        });
    }

    getStatus() {
        // 直接从磁盘读取最新配置，确保 UI 显示的任何时候都是文件里的真实值
        // 这是最稳健的方式，绕过所有内存缓存
        let fileConfig = {};
        try {
            const fs = require('fs');
            const path = require('path');
            const configPath = path.join(process.cwd(), 'config', 'default.json');
            if (fs.existsSync(configPath)) {
                fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            }
        } catch (e) {
            appLogger.error('Failed to read config file for status', e);
        }

        // 脱敏安全字段，仅告知是否仍为默认密码
        const hasCustomPassword = Boolean(fileConfig.security && fileConfig.security.adminPasswordHash);
        fileConfig.security = { isDefault: !hasCustomPassword };

        return {
            // Runtime Status
            connected: this.bridge.isConnected,
            linkReady: this.bridge.linkReady,
            congested: this.bridge.isCongested,
            activePort: this.bridge.port ? this.bridge.port.path : null,
            port: this.bridge.port ? this.bridge.port.path : null, // Restore for frontend compatibility
            activeBaudRate: this.bridge.baudRate,
            baudRate: this.bridge.baudRate, // Restore for frontend compatibility

            // Full Configuration (Source of Truth for settings UI)
            // 直接下发文件内容
            config: fileConfig,
            detectedLocalIp: detectLocalLanIp(),

            // Legacy / Component specific status (kept for runtime stats visibility)
            bridgeStats: this.bridge.stats,
            queueStats: this.scheduler.getStatus(),
            discoveredShares: this.fileSyncService.getDiscoveredShares(), // Expose discovered shares in status
            peerActivities: this.fileSyncService.getPeerActivities(),
            relayStatus: this.relayService ? this.relayService.getStatus() : null,
            routingStatus: this.routeEngine ? this.routeEngine.getStatus() : null,
            tunnelStatus: this.tunnelService ? this.tunnelService.getStatus() : null,
            remoteServices: this.httpProxyService.getRemoteServices()
        };
    }

    // ================= API Proxy & Tunnel Methods =================

    getTunnelStatus() {
        return this.tunnelService ? this.tunnelService.getStatus() : null;
    }

    async pullService(serviceId, params) {
        return await this.httpProxyService.pullService(serviceId, params);
    }

    async pullTransparent(serviceId, reqInfo, timeout) {
        return await this.httpProxyService.pullTransparent(serviceId, reqInfo, timeout);
    }

    startVirtualPort(options) {
        return this.httpProxyService.startVirtualPort(options);
    }

    stopVirtualPort(port) {
        this.httpProxyService.stopVirtualPort(port);
    }

    getVirtualPorts() {
        return this.httpProxyService.getVirtualPorts();
    }

    async queryRemoteServices(filter) {
        return await this.httpProxyService.queryRemoteServices(filter);
    }

    registerService(serviceId, config) {
        this.httpProxyService.registerService(serviceId, config);
    }

    unregisterService(serviceId) {
        this.httpProxyService.unregisterService(serviceId);
    }

    getLocalServices() {
        return this.httpProxyService.getLocalServicesMeta();
    }

    getRemoteServices() {
        return this.httpProxyService.getRemoteServices();
    }

    triggerSyncDiscovery() {
        this.fileSyncService.broadcastDiscovery();
        return this.fileSyncService.getDiscoveredShares();
    }

    // =========================================================================
    // 局域网 IP <-> 用户名对照表管理
    // =========================================================================

    normalizeIp(rawIp = '') {
        let ip = String(rawIp || '').trim();
        if (ip.startsWith('::ffff:')) ip = ip.slice(7);
        if (ip === '::1') ip = '127.0.0.1';
        return ip;
    }

    resolveUsername(rawIp, explicitNickname = undefined) {
        const ip = this.normalizeIp(rawIp);
        if (explicitNickname !== undefined) {
            const nick = String(explicitNickname === null ? '' : explicitNickname).trim();
            if (nick) {
                if (ip && this.ipUsers.get(ip) !== nick) {
                    this.ipUsers.set(ip, nick);
                    this._persistIpUsers();
                }
                return nick;
            }
            if (ip && this.ipUsers.has(ip)) {
                this.ipUsers.delete(ip);
                this._persistIpUsers();
            }
            return '';
        }
        return (ip && this.ipUsers.get(ip)) || '';
    }

    setIpUser(rawIp, username) {
        const ip = this.normalizeIp(rawIp);
        const name = String(username || '').trim();
        if (!ip || !name) throw new Error('IP and username are required');
        this.ipUsers.set(ip, name);
        this._persistIpUsers();
        return this.getIpUsers();
    }

    removeIpUser(rawIp) {
        const ip = this.normalizeIp(rawIp);
        this.ipUsers.delete(ip);
        this._persistIpUsers();
        return this.getIpUsers();
    }

    getIpUsers() {
        const obj = {};
        for (const [ip, name] of this.ipUsers.entries()) {
            obj[ip] = name;
        }
        return obj;
    }

    _persistIpUsers() {
        try {
            const fs = require('fs');
            const path = require('path');
            const configPath = path.join(process.cwd(), 'config', 'default.json');
            let currentConfig = {};
            if (fs.existsSync(configPath)) {
                currentConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            }
            if (!currentConfig.identity) currentConfig.identity = {};
            currentConfig.identity.ipUsers = this.getIpUsers();
            fs.writeFileSync(configPath, JSON.stringify(currentConfig, null, 2), 'utf8');
        } catch (err) {
            appLogger.warn('Failed to persist ipUsers:', err.message);
        }
    }

    // =========================================================================
    // 设置页简单管理密码校验与修改
    // =========================================================================

    _hashAdminPassword(password) {
        const crypto = require('crypto');
        return crypto.createHash('sha256').update(String(password), 'utf8').digest('hex');
    }

    _getAdminPasswordHash() {
        try {
            const fs = require('fs');
            const path = require('path');
            const configPath = path.join(process.cwd(), 'config', 'default.json');
            if (fs.existsSync(configPath)) {
                const currentConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                return (currentConfig.security && currentConfig.security.adminPasswordHash) || '';
            }
        } catch (err) {
            appLogger.warn('Failed to read adminPasswordHash:', err.message);
        }
        return '';
    }

    verifyAdminPassword(password) {
        const storedHash = this._getAdminPasswordHash();
        const isDefault = !storedHash;
        if (typeof password !== 'string' || !password) {
            return { valid: false, isDefault };
        }
        const crypto = require('crypto');
        const expectedHash = storedHash || this._hashAdminPassword('admin');
        const inputHash = this._hashAdminPassword(password);
        const expectedBuf = Buffer.from(expectedHash, 'utf8');
        const inputBuf = Buffer.from(inputHash, 'utf8');
        const valid = expectedBuf.length === inputBuf.length && crypto.timingSafeEqual(expectedBuf, inputBuf);
        return { valid, isDefault };
    }

    changeAdminPassword(currentPassword, newPassword) {
        const { valid } = this.verifyAdminPassword(currentPassword);
        if (!valid) {
            return { success: false, status: 401, error: '当前密码错误' };
        }
        if (typeof newPassword !== 'string' || newPassword.length < 4) {
            return { success: false, status: 400, error: '新密码长度不能少于 4 位' };
        }

        try {
            const fs = require('fs');
            const path = require('path');
            const configPath = path.join(process.cwd(), 'config', 'default.json');
            let currentConfig = {};
            if (fs.existsSync(configPath)) {
                currentConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            }
            currentConfig.security = {
                ...(currentConfig.security || {}),
                adminPasswordHash: this._hashAdminPassword(newPassword)
            };
            fs.writeFileSync(configPath, JSON.stringify(currentConfig, null, 2), 'utf8');
            return { success: true };
        } catch (err) {
            appLogger.error('Failed to persist adminPasswordHash:', err);
            return { success: false, status: 500, error: '保存密码失败' };
        }
    }

    // =========================================================================
    // 聊天记录分页、软删除与全网在线节点人员表
    // =========================================================================

    /**
     * 分页获取聊天历史记录（动态校对文件状态）
     */
    getChatHistory({ limit = 10, before = null } = {}) {
        const fs = require('fs');
        return this.chatHistoryService.getHistory({
            limit,
            before,
            resolveFileMeta: (msg) => {
                const meta = msg.fileMeta;
                if (!meta || !meta.fileId) return meta;
                if (this.relayService.activePulls && this.relayService.activePulls.has(meta.fileId)) {
                    return { ...meta, status: 'pulling' };
                }
                if (meta.fullPath && fs.existsSync(meta.fullPath)) {
                    return { ...meta, status: 'completed' };
                }
                const hitPath = this.relayService._findLocalFile(meta.fileId, meta.fileName);
                if (hitPath) {
                    return { ...meta, status: 'completed', fullPath: hitPath };
                }
                return { ...meta, status: 'relay_available', fullPath: null };
            }
        });
    }

    /**
     * 软删除自己发送的单条消息并全网同步撤回
     */
    deleteChatMessage(msgId, requesterIp = '') {
        const msg = this.chatHistoryService.getById(msgId);
        if (!msg || msg.is_delete === 1) {
            return { success: false, status: 404, error: '消息不存在' };
        }

        const localNodeId = this.routeEngine?.identity?.nodeId || '';
        const senderNodeId = msg.sender?.nodeId || '';
        if (!localNodeId || senderNodeId !== localNodeId) {
            return { success: false, status: 403, error: '只能删除自己发送的消息' };
        }

        if (msg.sender?.ip && requesterIp) {
            if (this.normalizeIp(msg.sender.ip) !== this.normalizeIp(requesterIp)) {
                return { success: false, status: 403, error: '只能删除自己发送的消息' };
            }
        }

        this.chatHistoryService.softDelete(msgId);
        try {
            this.messageService.broadcastDelete(msgId);
        } catch (err) {
            appLogger.debug(`广播消息撤回失败: ${err.message}`);
        }
        this.emit('chat_delete', { msgId });
        return { success: true, msgId };
    }

    /**
     * 软删除本机全部聊天记录
     */
    clearChatHistory() {
        this.chatHistoryService.softDeleteAll();
        this.emit('chat_clear', {});
    }

    /**
     * 更新本节点在线浏览器用户列表并向全网广播
     */
    updateLocalOnlineUsers(users = []) {
        this.localOnlineUsers = Array.isArray(users) ? users : [];
        this.broadcastPresence();
        this.emit('presence', this.getPresenceSnapshot());
    }

    /**
     * 广播本节点在线状态
     */
    broadcastPresence() {
        try {
            this.messageService.broadcastPresence(this.localOnlineUsers);
        } catch (err) {
            // 无可用链路时静默忽略
        }
    }

    /**
     * 获取全网在线节点及其下在线人员快照
     */
    getPresenceSnapshot() {
        const identity = this.routeEngine ? this.routeEngine.identity : this.messageService.identity;
        const localNode = {
            nodeId: identity.nodeId || '',
            nodeName: identity.nodeName || getSafeHostname(),
            network: identity.network || '',
            isLocal: true,
            users: this.localOnlineUsers
        };

        const remotes = Array.from(this.remotePresence.values())
            .sort((a, b) => (a.nodeName || '').localeCompare(b.nodeName || ''))
            .map(item => ({
                nodeId: item.nodeId,
                nodeName: item.nodeName,
                network: item.network,
                isLocal: false,
                users: item.users || []
            }));

        return [localNode, ...remotes];
    }
}

module.exports = AppController;
