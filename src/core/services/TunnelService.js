/**
 * TunnelService.js
 * 负责跨网 TCP 端口转发与隧道多路复用（发布/订阅服务模型）
 * 协议类型:
 *   PT.TUNNEL_CTRL (0x60) - 隧道生命周期控制 (OPEN_REQ, OPEN_ACK, OPEN_REJ, CLOSE_REQ)
 *   PT.TUNNEL_DATA (0x61) - 二进制 TCP 流量透明透传
 *
 * 架构特点:
 *   1. 零二进制依赖：纯 Node.js 原生 net 模块驱动，免编译、免集成终端。
 *   2. 发布即授权：受控端仅接受已发布的本地 TCP 服务 ID（OPEN_REQ 只携带 serviceId），
 *      由受控端本地解析真实 host:port，无需额外白名单与总开关。
 *   3. 双向多路复用：单个链路支持多会话并发，Session 隔离。
 */

const net = require('net');
const EventEmitter = require('events');
const { logger } = require('../../utils/logger');
const { getSafeHostname } = require('../../utils/osUtils');
const tunnelLogger = logger.create('Tunnel');

const PT = {
    TUNNEL_CTRL: 0x60,
    TUNNEL_DATA: 0x61
};

const CTRL_CMD = {
    OPEN_REQ: 'OPEN_REQ',
    OPEN_ACK: 'OPEN_ACK',
    OPEN_REJ: 'OPEN_REJ',
    CLOSE_REQ: 'CLOSE_REQ'
};

const MAX_CHUNK_SIZE = 1024; // 串口链路友好切片大小

class TunnelService extends EventEmitter {
    constructor() {
        super();
        this.scheduler = null;
        this.routeEngine = null;
        this.serviceResolver = null;

        // 本节点身份
        this.identity = {
            nodeName: getSafeHostname(),
            network: '',
            nodeId: ''
        };

        // 订阅端本地 TCP 监听端口 Map<portNum, { port, serviceId, targetNode, actualServiceId, host, server, serverV6, listening }>
        this.servers = new Map();

        // 订阅端发起的会话 Map<sessionId, Session>
        // Session: { sessionId, port, clientSocket, targetNode, serviceId, status, pendingData, bytesIn, bytesOut }
        this.clientSessions = new Map();

        // 发布端承接的会话 Map<sessionId, Session>
        // Session: { sessionId, targetSocket, clientNode, bytesIn, bytesOut }
        this.targetSessions = new Map();

        this._sessionCounter = 0;
    }

    setScheduler(scheduler) {
        this.scheduler = scheduler;
    }

    setRouteEngine(routeEngine) {
        this.routeEngine = routeEngine;
    }

    /**
     * 注入本地 TCP 服务解析器：(serviceId) => ({ host, port } | null)
     */
    setServiceResolver(resolver) {
        this.serviceResolver = typeof resolver === 'function' ? resolver : null;
    }

    setIdentity(identity) {
        if (!identity) return;
        if (identity.nodeName) this.identity.nodeName = identity.nodeName;
        if (identity.network !== undefined) this.identity.network = identity.network;
        if (identity.nodeId) this.identity.nodeId = identity.nodeId;
    }

    getInterestedTypes() {
        return [PT.TUNNEL_CTRL, PT.TUNNEL_DATA];
    }

    // =========================================================================
    // 订阅端本地 TCP 虚拟端口管理
    // =========================================================================

    /**
     * 启动一个绑定到远程 TCP 服务的本地监听端口
     */
    startTcpPort({ port, serviceId, targetNode, actualServiceId, host = '0.0.0.0', onStatus, onConnection }) {
        const portNum = parseInt(port, 10);
        if (!portNum || portNum < 1 || portNum > 65535) {
            throw new Error(`Invalid port number: ${port}`);
        }
        if (!targetNode || !actualServiceId) {
            throw new Error('targetNode and actualServiceId are required');
        }
        if (this.servers.has(portNum)) {
            throw new Error(`TCP 端口 ${portNum} 已在监听中`);
        }

        const entry = {
            port: portNum,
            serviceId,
            targetNode,
            actualServiceId,
            host: host || '0.0.0.0',
            server: null,
            serverV6: null,
            listening: false
        };

        const connectionHandler = (clientSocket) => {
            if (typeof onConnection === 'function') onConnection();
            this._handleClientConnection(portNum, { targetNode, serviceId: actualServiceId }, clientSocket);
        };

        const server = net.createServer(connectionHandler);

        server.on('error', (err) => {
            entry.listening = false;
            tunnelLogger.error(`[隧道] 监听异常 (${entry.host}:${portNum}): ${err.message}`);
            if (typeof onStatus === 'function') onStatus(false, err.message);
            this.emit('tunnel_error', { port: portNum, serviceId, error: err.message });
        });

        server.listen(portNum, entry.host, () => {
            entry.listening = true;
            tunnelLogger.info(`[隧道] TCP 虚拟端口启动: [${entry.host}:${portNum}] ⇄ 远程服务 [${targetNode}/${actualServiceId}]`);
            if (typeof onStatus === 'function') onStatus(true, null);
            this.emit('tunnel_started', { port: portNum, serviceId, targetNode, actualServiceId, host: entry.host });
        });

        entry.server = server;

        // 兼容 Node 18+ 下 localhost 优先解析为 ::1 的场景，伴随监听 IPv6 回环
        if (entry.host === '0.0.0.0' || entry.host === '127.0.0.1') {
            try {
                const serverV6 = net.createServer(connectionHandler);
                serverV6.on('error', () => {
                    entry.serverV6 = null;
                });
                serverV6.listen(portNum, '::1', () => {
                    tunnelLogger.debug(`[隧道] 伴随 IPv6 回环监听 [::1]:${portNum} -> ${targetNode}/${actualServiceId}`);
                });
                entry.serverV6 = serverV6;
            } catch (e) { /* ignore when IPv6 is unavailable */ }
        }

        this.servers.set(portNum, entry);
        return true;
    }

    /**
     * 停止指定本地 TCP 虚拟端口监听并回收对应会话
     */
    stopTcpPort(port) {
        const portNum = parseInt(port, 10);
        const entry = this.servers.get(portNum);
        if (!entry) return;

        tunnelLogger.info(`[隧道] 停止 TCP 虚拟端口监听: ${portNum}`);
        if (entry.server) {
            try { entry.server.close(); } catch (e) { /* ignore */ }
        }
        if (entry.serverV6) {
            try { entry.serverV6.close(); } catch (e) { /* ignore */ }
        }
        this.servers.delete(portNum);

        for (const [sessionId, session] of this.clientSessions.entries()) {
            if (session.port === portNum) {
                this._closeClientSession(sessionId, 'TCP port stopped');
            }
        }

        this.emit('tunnel_stopped', { port: portNum });
    }

    /**
     * 处理外部软件连入本地端口 (如 SSH 客户端连入 :2222)
     */
    _handleClientConnection(portNum, targetInfo, clientSocket) {
        const sessionId = `${this.identity.nodeName}_tun_${++this._sessionCounter}_${Date.now()}`;
        const { targetNode, serviceId } = targetInfo;

        tunnelLogger.info(`[隧道] 外部客户端连接就绪: session=${sessionId} (:${portNum}) -> 服务=[${targetNode}/${serviceId}]`);

        const session = {
            sessionId,
            port: portNum,
            clientSocket,
            targetNode,
            serviceId,
            status: 'opening', // opening -> connected
            pendingData: [],
            createdAt: Date.now(),
            bytesIn: 0,
            bytesOut: 0
        };

        this.clientSessions.set(sessionId, session);

        // 1. 发起跨网建立请求 OPEN_REQ（仅携带 serviceId，不暴露真实内网地址）
        this._sendTunnelCtrl(targetNode, {
            command: CTRL_CMD.OPEN_REQ,
            sessionId,
            serviceId
        });

        // 2. 监听外部 socket 读写
        clientSocket.on('data', (chunk) => {
            session.bytesIn += chunk.length;
            if (session.status === 'connected') {
                this._sliceAndSendData(session.targetNode, sessionId, chunk);
            } else {
                session.pendingData.push(chunk);
            }
        });

        clientSocket.on('close', () => {
            tunnelLogger.debug(`[隧道] 外部客户端断开: session=${sessionId}`);
            this._closeClientSession(sessionId, 'Client disconnected');
        });

        clientSocket.on('error', (err) => {
            tunnelLogger.warn(`[隧道] 外部客户端 Socket 异常: session=${sessionId}, err=${err.message}`);
            this._closeClientSession(sessionId, err.message);
        });
    }

    /**
     * 切片并通过 RouteEngine 发送 TUNNEL_DATA 载荷
     */
    _sliceAndSendData(targetDst, sessionId, buffer) {
        for (let offset = 0; offset < buffer.length; offset += MAX_CHUNK_SIZE) {
            const slice = buffer.slice(offset, Math.min(offset + MAX_CHUNK_SIZE, buffer.length));
            const packed = this._packDataPayload(sessionId, slice);

            if (this.routeEngine) {
                this.routeEngine.send({
                    type: PT.TUNNEL_DATA,
                    dst: targetDst,
                    payload: packed,
                    priority: 2
                });
            } else if (this.scheduler) {
                this.scheduler.enqueue(PT.TUNNEL_DATA, 0, packed, 2);
            }
        }
    }

    /**
     * 发送控制信令
     */
    _sendTunnelCtrl(targetDst, ctrlObj) {
        const body = Buffer.from(JSON.stringify(ctrlObj), 'utf8');
        if (this.routeEngine) {
            this.routeEngine.send({
                type: PT.TUNNEL_CTRL,
                dst: targetDst,
                payload: body,
                priority: 1
            });
        } else if (this.scheduler) {
            this.scheduler.enqueue(PT.TUNNEL_CTRL, 0, body, 1);
        }
    }

    // =========================================================================
    // 报文分发与核心逻辑 (Frame / Packet Handling)
    // =========================================================================

    /**
     * 处理收到的协议帧 (由 ServiceManager 或 RouteEngine 触发)
     */
    handleFrame(frame) {
        const srcNode = frame.route ? frame.route.src : '*';

        if (frame.type === PT.TUNNEL_CTRL) {
            this._handleTunnelCtrl(frame.body, srcNode);
        } else if (frame.type === PT.TUNNEL_DATA) {
            this._handleTunnelData(frame.body);
        }
    }

    /**
     * 控制帧信令处理 (OPEN_REQ, OPEN_ACK, OPEN_REJ, CLOSE_REQ)
     */
    _handleTunnelCtrl(bodyBuf, srcNode) {
        try {
            const ctrl = JSON.parse(bodyBuf.toString('utf8'));
            const { command, sessionId, serviceId, error } = ctrl;

            switch (command) {
                case CTRL_CMD.OPEN_REQ:
                    this._onReceiveOpenReq(sessionId, serviceId, srcNode);
                    break;

                case CTRL_CMD.OPEN_ACK:
                    this._onReceiveOpenAck(sessionId);
                    break;

                case CTRL_CMD.OPEN_REJ:
                    this._onReceiveOpenRej(sessionId, error);
                    break;

                case CTRL_CMD.CLOSE_REQ:
                    this._onReceiveCloseReq(sessionId);
                    break;

                default:
                    tunnelLogger.warn(`[隧道] 未知控制指令: ${command}`);
            }
        } catch (err) {
            tunnelLogger.error(`[隧道] 解析控制帧失败: ${err.message}`);
        }
    }

    /**
     * 发布端收到 OPEN_REQ: 根据本地已发布的 TCP 服务解析真实 host:port 并建连
     */
    _onReceiveOpenReq(sessionId, serviceId, clientNode) {
        tunnelLogger.info(`[隧道] 收到穿透连接请求: session=${sessionId} 来源=${clientNode} -> 服务=${serviceId}`);

        const target = (this.serviceResolver && serviceId) ? this.serviceResolver(serviceId) : null;
        if (!target || !target.host || !target.port) {
            tunnelLogger.warn(`[隧道] 拒绝访问未发布或不可用的 TCP 服务: ${serviceId}`);
            this._sendTunnelCtrl(clientNode, {
                command: CTRL_CMD.OPEN_REJ,
                sessionId,
                error: `TCP service "${serviceId}" is not published or unavailable`
            });
            return;
        }

        const { host: targetHost, port: targetPort } = target;

        const targetSocket = net.createConnection({ host: targetHost, port: targetPort }, () => {
            tunnelLogger.info(`[隧道] 成功连接本地目标服务: session=${sessionId} (${serviceId} -> ${targetHost}:${targetPort})`);

            const session = {
                sessionId,
                targetSocket,
                clientNode,
                createdAt: Date.now(),
                bytesIn: 0,
                bytesOut: 0
            };
            this.targetSessions.set(sessionId, session);

            this._sendTunnelCtrl(clientNode, {
                command: CTRL_CMD.OPEN_ACK,
                sessionId
            });
        });

        targetSocket.on('data', (chunk) => {
            const session = this.targetSessions.get(sessionId);
            if (session) {
                session.bytesOut += chunk.length;
                this._sliceAndSendData(session.clientNode, sessionId, chunk);
            }
        });

        targetSocket.on('close', () => {
            tunnelLogger.debug(`[隧道] 目标服务断开: session=${sessionId}`);
            this._closeTargetSession(sessionId, true);
        });

        targetSocket.on('error', (err) => {
            tunnelLogger.warn(`[隧道] 目标服务 Socket 异常: session=${sessionId}, err=${err.message}`);
            if (!this.targetSessions.has(sessionId)) {
                this._sendTunnelCtrl(clientNode, {
                    command: CTRL_CMD.OPEN_REJ,
                    sessionId,
                    error: err.message
                });
            } else {
                this._closeTargetSession(sessionId, true);
            }
        });
    }

    /**
     * 订阅端收到 OPEN_ACK: 隧道握手成功
     */
    _onReceiveOpenAck(sessionId) {
        const session = this.clientSessions.get(sessionId);
        if (!session) return;

        tunnelLogger.info(`[隧道] 跨网隧道完全建立: session=${sessionId}`);
        session.status = 'connected';

        if (session.pendingData.length > 0) {
            for (const chunk of session.pendingData) {
                this._sliceAndSendData(session.targetNode, sessionId, chunk);
            }
            session.pendingData = [];
        }
    }

    /**
     * 订阅端收到 OPEN_REJ: 远端拒绝
     */
    _onReceiveOpenRej(sessionId, error) {
        tunnelLogger.warn(`[隧道] 目标拒绝连接: session=${sessionId}, reason=${error}`);
        this._closeClientSession(sessionId, `Rejected: ${error}`);
    }

    /**
     * 任意一端收到 CLOSE_REQ: 对端请求断开
     */
    _onReceiveCloseReq(sessionId) {
        if (this.clientSessions.has(sessionId)) {
            this._closeClientSession(sessionId, 'Remote requested close', false);
        }
        if (this.targetSessions.has(sessionId)) {
            this._closeTargetSession(sessionId, false);
        }
    }

    /**
     * 数据帧处理 (PT.TUNNEL_DATA)
     */
    _handleTunnelData(bodyBuf) {
        const unpacked = this._unpackDataPayload(bodyBuf);
        if (!unpacked) return;

        const { sessionId, payload } = unpacked;

        // 1. 如果本节点是订阅端，写入外部客户端 socket
        const clientSession = this.clientSessions.get(sessionId);
        if (clientSession && clientSession.clientSocket) {
            clientSession.bytesOut += payload.length;
            clientSession.clientSocket.write(payload);
            return;
        }

        // 2. 如果本节点是发布端，写入目标真实服务 socket
        const targetSession = this.targetSessions.get(sessionId);
        if (targetSession && targetSession.targetSocket) {
            targetSession.bytesIn += payload.length;
            targetSession.targetSocket.write(payload);
        }
    }

    // =========================================================================
    // 会话生命周期与清理
    // =========================================================================

    _closeClientSession(sessionId, reason, notifyRemote = true) {
        const session = this.clientSessions.get(sessionId);
        if (!session) return;

        this.clientSessions.delete(sessionId);

        if (session.clientSocket) {
            try { session.clientSocket.destroy(); } catch (e) { }
        }

        if (notifyRemote && session.targetNode) {
            this._sendTunnelCtrl(session.targetNode, {
                command: CTRL_CMD.CLOSE_REQ,
                sessionId
            });
        }

        tunnelLogger.debug(`[隧道] 订阅端会话销毁: session=${sessionId}, reason=${reason}`);
    }

    _closeTargetSession(sessionId, notifyRemote = true) {
        const session = this.targetSessions.get(sessionId);
        if (!session) return;

        this.targetSessions.delete(sessionId);

        if (session.targetSocket) {
            try { session.targetSocket.destroy(); } catch (e) { }
        }

        if (notifyRemote && session.clientNode) {
            this._sendTunnelCtrl(session.clientNode, {
                command: CTRL_CMD.CLOSE_REQ,
                sessionId
            });
        }

        tunnelLogger.debug(`[隧道] 发布端会话销毁: session=${sessionId}`);
    }

    /**
     * 链路故障或系统停止时回收全部活跃会话
     */
    closeAllSessions() {
        tunnelLogger.warn('[隧道] 回收所有跨网活跃隧道会话');
        for (const sessionId of Array.from(this.clientSessions.keys())) {
            this._closeClientSession(sessionId, 'System reset', false);
        }
        for (const sessionId of Array.from(this.targetSessions.keys())) {
            this._closeTargetSession(sessionId, false);
        }
    }

    /**
     * 停止所有服务与监听
     */
    stop() {
        this.closeAllSessions();
        for (const port of Array.from(this.servers.keys())) {
            this.stopTcpPort(port);
        }
    }

    // =========================================================================
    // 编解码辅助与状态快照
    // =========================================================================

    /**
     * 封包: [2B idLen] + [idBytes] + [raw payload]
     */
    _packDataPayload(sessionId, buffer) {
        const idBuf = Buffer.from(sessionId, 'utf8');
        const out = Buffer.alloc(2 + idBuf.length + buffer.length);
        out.writeUInt16BE(idBuf.length, 0);
        idBuf.copy(out, 2);
        buffer.copy(out, 2 + idBuf.length);
        return out;
    }

    /**
     * 解包: 提取 sessionId 与原始 payload
     */
    _unpackDataPayload(buf) {
        if (!buf || buf.length < 2) return null;
        const idLen = buf.readUInt16BE(0);
        if (buf.length < 2 + idLen) return null;
        const sessionId = buf.slice(2, 2 + idLen).toString('utf8');
        const payload = buf.slice(2 + idLen);
        return { sessionId, payload };
    }

    /**
     * 获取状态快照供 WebUI / 监控展现
     */
    getStatus() {
        const tcpPorts = [];
        for (const entry of this.servers.values()) {
            tcpPorts.push({
                port: entry.port,
                host: entry.host,
                serviceId: entry.serviceId,
                targetNode: entry.targetNode,
                actualServiceId: entry.actualServiceId,
                listening: entry.listening
            });
        }

        return {
            tcpPorts,
            activeClientSessions: this.clientSessions.size,
            activeTargetSessions: this.targetSessions.size
        };
    }
}

module.exports = TunnelService;
