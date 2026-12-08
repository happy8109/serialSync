import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

const ACTIVE_TRANSFER_STATUSES = new Set(['sending', 'receiving', 'pulling', 'paused']);

function mergeFileMetaTransfers(existingTransfers, msgs) {
    if (!Array.isArray(msgs) || msgs.length === 0) return existingTransfers;
    let next = existingTransfers;
    let cloned = false;

    const ensureCloned = () => {
        if (!cloned) {
            next = [...existingTransfers];
            cloned = true;
        }
    };

    for (const msg of msgs) {
        if (!msg || msg.type !== 'file' || !msg.fileMeta) continue;
        const meta = msg.fileMeta;
        const id = msg.transferId || meta.fileId;
        if (!id) continue;

        const idx = next.findIndex(t => t.id === id);
        if (idx === -1) {
            ensureCloned();
            next.push({
                id,
                name: meta.fileName || msg.text || msg.content || '未知文件',
                size: meta.fileSize || 0,
                progress: meta.status === 'completed' ? 100 : 0,
                speed: 0,
                status: meta.status || 'relay_available',
                direction: meta.direction || 'receive',
                fullPath: meta.fullPath || null,
                sender: msg.sender || null
            });
        } else {
            const cur = next[idx];
            if (!ACTIVE_TRANSFER_STATUSES.has(cur.status) && meta.status === 'completed' && (cur.status !== 'completed' || (!cur.fullPath && meta.fullPath))) {
                ensureCloned();
                next[idx] = {
                    ...cur,
                    status: 'completed',
                    progress: 100,
                    fullPath: meta.fullPath || cur.fullPath,
                    sender: cur.sender || msg.sender || null
                };
            }
        }
    }

    return next;
}

export const useAppStore = create(
    persist(
        (set) => ({
            // Connection Status (Not persisted)
            isConnected: null, // Start as null to distinguish from 'explicitly false'
            linkReady: false, // 对端是否在线 (心跳确认)
            port: null,
            baudRate: null,
            stats: { rxBytes: 0, txBytes: 0, crcErrors: 0 },
            peerActivities: {},
            relayStatus: null,
            setConnectionStatus: (status) => set((state) => ({
                isConnected: status.connected !== undefined ? status.connected : state.isConnected,
                linkReady: status.linkReady !== undefined ? status.linkReady : state.linkReady,
                port: status.port !== undefined ? status.port : state.port,
                baudRate: status.baudRate !== undefined ? status.baudRate : state.baudRate,
                stats: status.bridgeStats !== undefined ? status.bridgeStats : state.stats,
                config: status.config !== undefined ? status.config : state.config,
                discoveredShares: status.discoveredShares || state.discoveredShares,
                peerActivities: status.peerActivities || state.peerActivities,
                remoteServices: status.remoteServices !== undefined ? status.remoteServices : state.remoteServices,
                relayStatus: status.relayStatus !== undefined ? status.relayStatus : state.relayStatus
            })),

            // Active Tab
            activeTab: 'chat',
            setActiveTab: (tab) => set({ activeTab: tab }),

            // Identity
            nickname: '',
            setNickname: (nickname) => set({ nickname }),
            clientIdentity: { ip: '', nodeId: '', nickname: '' },
            setClientIdentity: (clientIdentity) => set({ clientIdentity: clientIdentity || { ip: '', nodeId: '', nickname: '' } }),

            // Online Nodes & Users Presence
            onlineNodes: [],
            setOnlineNodes: (onlineNodes) => set({ onlineNodes: Array.isArray(onlineNodes) ? onlineNodes : [] }),

            // Data Streams (Not persisted)
            logs: [],
            addLog: (log) => set((state) => {
                const last = state.logs[state.logs.length - 1];
                if (last && last.tag === log.tag && last.message === log.message && Math.abs((log.timestamp || 0) - (last.timestamp || 0)) < 1000) {
                    return state;
                }
                return { logs: [...state.logs.slice(-99), log] };
            }),

            // Chat History (Server-backed, not persisted to localStorage)
            messages: [],
            historyHasMore: false,
            historyNextBefore: null,
            historyLoaded: false,
            historyLoading: false,
            setHistoryLoading: (historyLoading) => set({ historyLoading }),
            setInitialHistory: ({ messages = [], hasMore = false, nextBefore = null }) => set((state) => {
                const seen = new Set();
                const deduped = [];
                for (const m of messages) {
                    if (m && m.id && !seen.has(m.id)) {
                        seen.add(m.id);
                        deduped.push(m);
                    }
                }
                return {
                    messages: deduped,
                    historyHasMore: Boolean(hasMore),
                    historyNextBefore: nextBefore || null,
                    historyLoaded: true,
                    historyLoading: false,
                    transfers: mergeFileMetaTransfers(state.transfers, deduped)
                };
            }),
            prependHistory: ({ messages = [], hasMore = false, nextBefore = null }) => set((state) => {
                const existingIds = new Set(state.messages.map(m => m.id));
                const older = [];
                for (const m of messages) {
                    if (m && m.id && !existingIds.has(m.id)) {
                        existingIds.add(m.id);
                        older.push(m);
                    }
                }
                return {
                    messages: [...older, ...state.messages],
                    historyHasMore: Boolean(hasMore),
                    historyNextBefore: nextBefore || null,
                    historyLoading: false,
                    transfers: mergeFileMetaTransfers(state.transfers, older)
                };
            }),
            addMessage: (msg) => set((state) => {
                if (!msg || !msg.id) return state;
                if (state.messages.some(m => m.id === msg.id)) return state;
                return {
                    messages: [...state.messages, msg],
                    transfers: mergeFileMetaTransfers(state.transfers, [msg])
                };
            }),
            removeMessage: (msgId) => set((state) => ({
                messages: state.messages.filter(m => m.id !== msgId)
            })),
            clearMessages: () => set({
                messages: [],
                historyHasMore: false,
                historyNextBefore: null
            }),

            // File Transfers (Runtime metadata)
            transfers: [],
            updateTransfer: (id, data) => set((state) => {
                const index = state.transfers.findIndex(t => t.id === id);
                if (index === -1) {
                    return { transfers: [{ id, status: 'sending', ...data }, ...state.transfers] };
                }
                const newTransfers = [...state.transfers];
                newTransfers[index] = { ...newTransfers[index], ...data };
                return { transfers: newTransfers };
            }),
            removeTransfer: (id) => set((state) => ({
                transfers: state.transfers.filter(t => t.id !== id)
            })),
            clearTransfers: () => set({ transfers: [] }),

            // Sync Discovery
            discoveredShares: [],
            setDiscoveredShares: (shares) => set({ discoveredShares: shares }),

            // Remote Services Discovery
            remoteServices: [],
            setRemoteServices: (services) => set({ remoteServices: Array.isArray(services) ? services : [] }),
        }),
        {
            name: 'serial-sync-storage', // localStorage key
            storage: createJSONStorage(() => localStorage),
            partialize: (state) => ({
                nickname: state.nickname
            }),
        }
    )
);

export default useAppStore;
