/**
 * ChatHistoryService.js
 * 服务端聊天记录持久化服务（JSON 文件存储，保留最近 100 条，支持分页、软删除与文件索引恢复）
 */

const fs = require('fs');
const path = require('path');
const { logger } = require('../../utils/logger');

const historyLogger = logger.create('ChatHistory');

const MAX_MESSAGES = 100;
const DEFAULT_LIMIT = 10;

class ChatHistoryService {
    constructor(options = {}) {
        this.dataDir = options.dataDir || path.join(process.cwd(), 'data');
        this.filePath = options.filePath || path.join(this.dataDir, 'chat-history.json');
        this.maxMessages = options.maxMessages || MAX_MESSAGES;
        this.messages = [];
        this.load();
    }

    /**
     * 从磁盘加载历史记录
     */
    load() {
        try {
            if (!fs.existsSync(this.filePath)) {
                this.messages = [];
                return;
            }
            const raw = fs.readFileSync(this.filePath, 'utf8');
            if (!raw || !raw.trim()) {
                this.messages = [];
                return;
            }
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                this.messages = parsed.slice(-this.maxMessages);
            } else {
                this.messages = [];
            }
        } catch (err) {
            historyLogger.warn(`加载聊天记录失败，将使用空列表: ${err.message}`);
            this.messages = [];
        }
    }

    /**
     * 原子写入 UTF-8 JSON 至磁盘
     */
    save() {
        try {
            if (!fs.existsSync(this.dataDir)) {
                fs.mkdirSync(this.dataDir, { recursive: true });
            }
            const tmpPath = `${this.filePath}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(this.messages, null, 2), 'utf8');
            fs.renameSync(tmpPath, this.filePath);
        } catch (err) {
            historyLogger.error(`保存聊天记录失败: ${err.message}`);
        }
    }

    /**
     * 新增聊天记录（按 id 去重，超出上限截断保留最新 100 条）
     * @param {Object} msg
     * @returns {Object|null}
     */
    addMessage(msg) {
        if (!msg || !msg.id) return null;

        if (this.messages.some(m => m.id === msg.id)) {
            return null;
        }

        const record = {
            id: String(msg.id),
            type: msg.type === 'file' ? 'file' : 'text',
            text: msg.text || msg.content || '',
            transferId: msg.transferId || null,
            fileMeta: msg.type === 'file' && msg.fileMeta ? {
                fileId: msg.fileMeta.fileId || msg.transferId || '',
                fileName: msg.fileMeta.fileName || msg.text || '',
                fileSize: Number(msg.fileMeta.fileSize) || 0,
                fullPath: msg.fileMeta.fullPath || null,
                status: msg.fileMeta.status || 'relay_available',
                direction: msg.fileMeta.direction || 'receive'
            } : null,
            sender: {
                nodeId: (msg.sender && msg.sender.nodeId) || '',
                nodeName: (msg.sender && msg.sender.nodeName) || '',
                network: (msg.sender && msg.sender.network) || '',
                nickname: (msg.sender && msg.sender.nickname) || '',
                ip: (msg.sender && msg.sender.ip) || ''
            },
            timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : (Date.parse(msg.timestamp) || Date.now()),
            is_delete: msg.is_delete === 1 ? 1 : 0
        };

        this.messages.push(record);
        if (this.messages.length > this.maxMessages) {
            this.messages = this.messages.slice(-this.maxMessages);
        }
        this.save();
        return record;
    }

    /**
     * 更新指定文件 ID 对应消息的传输状态与本地路径
     * @param {string} fileId
     * @param {Object} patch
     * @returns {boolean}
     */
    updateFileStatus(fileId, patch = {}) {
        if (!fileId) return false;
        let updated = false;
        for (const msg of this.messages) {
            if (msg.type === 'file' && msg.transferId === fileId && msg.fileMeta) {
                if (patch.status !== undefined) msg.fileMeta.status = patch.status;
                if (patch.fullPath !== undefined) msg.fileMeta.fullPath = patch.fullPath;
                updated = true;
            }
        }
        if (updated) {
            this.save();
        }
        return updated;
    }

    /**
     * 分页获取有效（未软删除）聊天记录
     * @param {Object} options
     * @param {number} [options.limit=10]
     * @param {string|number|null} [options.before=null] - 上一页首条消息 ID 或时间戳
     * @param {Function|null} [options.resolveFileMeta=null] - 动态校对文件状态的回调
     * @returns {{ messages: Array, hasMore: boolean, nextBefore: string|null, total: number }}
     */
    getHistory({ limit = DEFAULT_LIMIT, before = null, resolveFileMeta = null } = {}) {
        const safeLimit = Math.max(1, Math.min(Number(limit) || DEFAULT_LIMIT, this.maxMessages));
        const active = this.messages.filter(m => m.is_delete !== 1);

        let endIndex = active.length;
        if (before !== null && before !== undefined && String(before) !== '') {
            const beforeStr = String(before);
            const idx = active.findIndex(m => m.id === beforeStr);
            if (idx !== -1) {
                endIndex = idx;
            } else {
                const rawIdx = this.messages.findIndex(m => m.id === beforeStr);
                if (rawIdx !== -1) {
                    const beforeIds = new Set(this.messages.slice(0, rawIdx).map(m => m.id));
                    endIndex = active.filter(m => beforeIds.has(m.id)).length;
                } else if (/^\d+$/.test(beforeStr)) {
                    const ts = Number(beforeStr);
                    endIndex = active.filter(m => m.timestamp < ts).length;
                }
            }
        }

        const startIndex = Math.max(0, endIndex - safeLimit);
        const slice = active.slice(startIndex, endIndex);

        const resultMessages = slice.map(msg => {
            if (msg.type === 'file' && msg.fileMeta && typeof resolveFileMeta === 'function') {
                const resolvedMeta = resolveFileMeta(msg);
                return {
                    ...msg,
                    sender: { ...msg.sender },
                    fileMeta: resolvedMeta ? { ...resolvedMeta } : { ...msg.fileMeta }
                };
            }
            return {
                ...msg,
                sender: { ...msg.sender },
                fileMeta: msg.fileMeta ? { ...msg.fileMeta } : null
            };
        });

        return {
            messages: resultMessages,
            hasMore: startIndex > 0,
            nextBefore: resultMessages.length > 0 ? resultMessages[0].id : null,
            total: active.length
        };
    }

    /**
     * 按 ID 查找消息
     * @param {string} msgId
     * @returns {Object|null}
     */
    getById(msgId) {
        if (!msgId) return null;
        return this.messages.find(m => m.id === msgId) || null;
    }

    /**
     * 软删除单条消息
     * @param {string} msgId
     * @returns {boolean}
     */
    softDelete(msgId) {
        const target = this.getById(msgId);
        if (!target || target.is_delete === 1) return false;
        target.is_delete = 1;
        this.save();
        return true;
    }

    /**
     * 软删除所有消息（清空记录）
     */
    softDeleteAll() {
        let changed = false;
        for (const msg of this.messages) {
            if (msg.is_delete !== 1) {
                msg.is_delete = 1;
                changed = true;
            }
        }
        if (changed) {
            this.save();
        }
    }

    /**
     * 启动时根据历史文件记录恢复 RelayService 的本地文件索引，确保重启后仍可被对端拉取或本端下载
     * @param {RelayService} relayService
     */
    restoreFileIndex(relayService) {
        if (!relayService || !relayService.fileIndex) return;
        let restored = 0;
        for (const msg of this.messages) {
            if (msg.is_delete === 1 || msg.type !== 'file' || !msg.fileMeta) continue;
            const { fileId, fileName, fullPath } = msg.fileMeta;
            if (!fileId) continue;

            let hitPath = null;
            if (fullPath && fs.existsSync(fullPath)) {
                hitPath = fullPath;
            } else if (typeof relayService._getStagingPath === 'function') {
                const stagingPath = relayService._getStagingPath(fileId);
                if (fs.existsSync(stagingPath)) {
                    hitPath = stagingPath;
                }
            }

            if (hitPath) {
                relayService.fileIndex.set(fileId, {
                    fileName: fileName || fileId,
                    fullPath: hitPath,
                    md5: fileId,
                    local: true
                });
                restored++;
            }
        }
        if (restored > 0) {
            historyLogger.info(`启动恢复本地文件索引 ${restored} 条`);
        }
    }
}

module.exports = ChatHistoryService;
