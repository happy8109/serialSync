/**
 * MessageService.js
 * 负责处理聊天消息 (P1)
 * v3.1 - Body 升级为 JSON 格式，支持 sender 身份标识和 msgId 去重
 */

const EventEmitter = require('events');
const config = require('config');
const { getSafeHostname } = require('../../utils/osUtils');

class MessageService extends EventEmitter {
    constructor() {
        super();
        this.scheduler = null;
        this.routeEngine = null;
        this.maxLength = config.has('message.maxLength') ? config.get('message.maxLength') : 4096;

        // 节点身份信息（由 AppController 注入）
        this.identity = {
            nodeName: getSafeHostname(),
            network: '',
            nodeId: ''
        };

        // 消息去重（保留最近 500 条 msgId）
        this.seenMsgIds = new Set();
        this.msgIdQueue = [];
        this.MAX_SEEN_IDS = 500;
    }

    /**
     * 由 ServiceManager 注入
     */
    setScheduler(scheduler) {
        this.scheduler = scheduler;
    }

    /**
     * 注入路由引擎
     * @param {RouteEngine} routeEngine
     */
    setRouteEngine(routeEngine) {
        this.routeEngine = routeEngine;
    }

    /**
     * 设置节点身份信息
     * @param {Object} identity - { nodeName, network, nodeId }
     */
    setIdentity(identity) {
        if (!identity) return;
        if (identity.nodeName) this.identity.nodeName = identity.nodeName;
        if (identity.network !== undefined) this.identity.network = identity.network;
        if (identity.nodeId) this.identity.nodeId = identity.nodeId;
    }

    /**
     * 声明感兴趣的包类型
     */
    getInterestedTypes() {
        return [0x10, 0x11, 0x12]; // MSG_TEXT, MSG_DELETE, NODE_PRESENCE
    }

    /**
     * 处理接收到的帧
     */
    handleFrame(frame) {
        if (frame.type === 0x10) {
            try {
                const raw = frame.body.toString('utf8');
                const msgData = JSON.parse(raw);

                // 去重检查
                if (msgData.msgId) {
                    if (this.seenMsgIds.has(msgData.msgId)) {
                        return;
                    }
                    this.seenMsgIds.add(msgData.msgId);
                    this.msgIdQueue.push(msgData.msgId);
                    if (this.msgIdQueue.length > this.MAX_SEEN_IDS) {
                        const old = this.msgIdQueue.shift();
                        this.seenMsgIds.delete(old);
                    }
                }

                this.emit('message', {
                    id: msgData.msgId || Date.now() + '-' + Math.random().toString(36).substr(2, 9),
                    msgId: msgData.msgId,
                    sender: msgData.sender || null,
                    text: msgData.content || '',
                    timestamp: msgData.timestamp || Date.now()
                });
            } catch (err) {
                // 解析 JSON 失败忽略或记录
            }
        } else if (frame.type === 0x11) {
            try {
                const data = JSON.parse(frame.body.toString('utf8'));
                if (data && data.msgId) {
                    this.emit('message_delete', {
                        msgId: data.msgId,
                        nodeId: data.nodeId || '',
                        timestamp: data.timestamp || Date.now()
                    });
                }
            } catch (err) {
                // 忽略格式错误的撤回帧
            }
        } else if (frame.type === 0x12) {
            try {
                const data = JSON.parse(frame.body.toString('utf8'));
                if (data && data.nodeId && data.nodeId !== this.identity.nodeId) {
                    this.emit('presence', {
                        nodeId: data.nodeId,
                        nodeName: data.nodeName || data.nodeId,
                        network: data.network || '',
                        users: Array.isArray(data.users) ? data.users : [],
                        timestamp: data.timestamp || Date.now(),
                        fromLinkId: frame.fromLinkId || null
                    });
                }
            } catch (err) {
                // 忽略格式错误的在线状态帧
            }
        }
    }

    /**
     * 发送消息
     * @param {string} text - 消息文本
     * @param {Object} senderOverride - 来自 WebUI 的发送者信息 { nickname, ip }
     */
    sendMessage(text, senderOverride = {}) {
        if (!this.scheduler) throw new Error('Scheduler not set');

        const msgPrefix = this.identity.nodeId || this.identity.nodeName;
        const msgId = `${msgPrefix}_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

        // 标记已见，防止环路返回
        this.seenMsgIds.add(msgId);
        this.msgIdQueue.push(msgId);
        if (this.msgIdQueue.length > this.MAX_SEEN_IDS) {
            const old = this.msgIdQueue.shift();
            this.seenMsgIds.delete(old);
        }

        const payload = {
            msgId,
            sender: {
                nickname: senderOverride.nickname || '',
                nodeName: this.identity.nodeName,
                network: this.identity.network,
                nodeId: this.identity.nodeId || '',
                ip: senderOverride.ip || ''
            },
            content: text,
            timestamp: Date.now()
        };

        const body = Buffer.from(JSON.stringify(payload), 'utf8');

        if (body.length > this.maxLength) {
            throw new Error(`Message too long (max ${this.maxLength} bytes)`);
        }

        this._sendBroadcastFrame(0x10, body, 1);

        return payload;
    }

    /**
     * 广播单条消息撤回/软删除指令 (0x11)
     * @param {string} msgId
     */
    broadcastDelete(msgId) {
        if (!msgId) return;
        const body = Buffer.from(JSON.stringify({
            msgId,
            nodeId: this.identity.nodeId || '',
            timestamp: Date.now()
        }), 'utf8');
        this._sendBroadcastFrame(0x11, body, 1);
    }

    /**
     * 广播本节点在线状态与在线人员列表 (0x12)
     * @param {Array} users
     */
    broadcastPresence(users = []) {
        if (!this.identity.nodeId) return;
        const body = Buffer.from(JSON.stringify({
            nodeId: this.identity.nodeId,
            nodeName: this.identity.nodeName,
            network: this.identity.network,
            users: Array.isArray(users) ? users : [],
            timestamp: Date.now()
        }), 'utf8');
        this._sendBroadcastFrame(0x12, body, 2);
    }

    /**
     * 统一发送全网广播帧（优先路由引擎，回退串口调度器）
     */
    _sendBroadcastFrame(type, body, priority = 1) {
        if (this.routeEngine) {
            this.routeEngine.send({
                type,
                dst: '*',
                payload: body,
                priority
            });
        } else if (this.scheduler) {
            this.scheduler.enqueue(type, 0, body, priority);
        } else {
            throw new Error('No transport available to send message');
        }
    }
}

module.exports = MessageService;
