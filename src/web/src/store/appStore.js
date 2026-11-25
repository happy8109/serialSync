import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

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

            // Data Streams (Not persisted)
            logs: [],
            addLog: (log) => set((state) => {
                const last = state.logs[state.logs.length - 1];
                if (last && last.tag === log.tag && last.message === log.message && Math.abs((log.timestamp || 0) - (last.timestamp || 0)) < 1000) {
                    return state;
                }
                return { logs: [...state.logs.slice(-99), log] };
            }),

            // Chat History (Persisted)
            messages: [],
            addMessage: (msg) => set((state) => {
                if (state.messages.some(m => m.id === msg.id)) return state;
                return { messages: [...state.messages, msg] };
            }),
            clearMessages: () => set({ messages: [] }),

            // File Transfers (Persisted metadata)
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
                nickname: state.nickname,
                messages: state.messages,
                transfers: state.transfers.map(t => ({
                    ...t,
                    // 不持久化实时变化的进度和速度数据，只保留元数据
                    progress: t.status === 'completed' ? 100 : 0,
                    speed: 0,
                    fullPath: t.fullPath,
                    status: t.status === 'completed' ? 'completed' : 'failed'
                }))
            }),
        }
    )
);

export default useAppStore;
