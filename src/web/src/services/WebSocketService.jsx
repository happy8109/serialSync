import { useEffect, useRef } from 'react';
import useAppStore from '../store/appStore';

const WebSocketService = () => {
    const {
        nickname,
        setNickname,
        setConnectionStatus,
        setClientIdentity,
        setOnlineNodes,
        setInitialHistory,
        addLog,
        addMessage,
        removeMessage,
        clearMessages,
        updateTransfer,
        setDiscoveredShares,
        setRemoteServices
    } = useAppStore();
    const wsRef = useRef(null);

    // 同步当前浏览器昵称变化至服务端在线用户列表
    useEffect(() => {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'presence_update', nickname: nickname || '' }));
        }
    }, [nickname]);

    useEffect(() => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws`;

        let ws;
        let reconnectTimer;
        let isUnmounted = false;

        const fetchInitialHistory = async () => {
            try {
                const res = await fetch('/api/chat/history?limit=10');
                const json = await res.json();
                if (!isUnmounted && json && json.success && json.data) {
                    setInitialHistory(json.data);
                }
            } catch (err) {
                console.error('Failed to load initial chat history:', err);
            }
        };

        const connect = () => {
            if (isUnmounted) return;

            ws = new WebSocket(wsUrl);
            wsRef.current = ws;

            ws.onopen = () => {
                if (isUnmounted) {
                    ws.close();
                    return;
                }
                console.log('WebSocket connected');
                addLog({ timestamp: Date.now(), level: 'info', tag: 'SYSTEM', message: 'WebSocket connected' });

                const currentNick = useAppStore.getState().nickname || '';
                if (currentNick) {
                    ws.send(JSON.stringify({ type: 'presence_update', nickname: currentNick }));
                }
                fetchInitialHistory();
            };

            ws.onmessage = (event) => {
                if (isUnmounted) return;
                try {
                    const { type, data } = JSON.parse(event.data);

                    switch (type) {
                        case 'status': {
                            const oldConnected = useAppStore.getState().isConnected;
                            const newConnected = data.connected;
                            setConnectionStatus(data);

                            if (oldConnected !== null && oldConnected !== newConnected) {
                                addLog({
                                    timestamp: Date.now(),
                                    level: 'info',
                                    tag: 'SYSTEM',
                                    message: newConnected ? `串口已连接: ${data.port}` : '串口已断开'
                                });
                            }
                            break;
                        }
                        case 'client_identity':
                            setClientIdentity(data);
                            if (!useAppStore.getState().nickname && data?.nickname) {
                                setNickname(data.nickname);
                            }
                            break;
                        case 'presence':
                            setOnlineNodes(data);
                            break;
                        case 'chat':
                            addMessage({
                                id: data.id || `msg_${Date.now()}`,
                                from: data.from,
                                type: data.type || 'text',
                                text: data.text,
                                sender: data.sender || null,
                                timestamp: data.timestamp || Date.now()
                            });
                            break;
                        case 'chat_file':
                            addMessage(data);
                            break;
                        case 'chat_delete':
                            if (data?.msgId) {
                                removeMessage(data.msgId);
                            }
                            break;
                        case 'chat_clear':
                            clearMessages();
                            break;
                        case 'file_notify': {
                            const meta = data.fileMeta || {
                                fileId: data.fileId,
                                fileName: data.fileName,
                                fileSize: data.fileSize,
                                fullPath: null,
                                status: 'relay_available',
                                direction: 'receive'
                            };
                            updateTransfer(data.fileId, {
                                id: data.fileId,
                                name: meta.fileName || data.fileName,
                                size: meta.fileSize ?? data.fileSize,
                                progress: meta.status === 'completed' ? 100 : 0,
                                speed: 0,
                                status: meta.status || 'relay_available',
                                direction: meta.direction || 'receive',
                                fullPath: meta.fullPath || null,
                                sender: data.sender || null
                            });
                            addMessage({
                                id: data.id || data.msgId || `msg_${data.fileId}_${Date.now()}`,
                                type: 'file',
                                text: meta.fileName || data.fileName,
                                content: meta.fileName || data.fileName,
                                transferId: data.fileId,
                                fileMeta: meta,
                                sender: data.sender || null,
                                timestamp: data.timestamp || Date.now()
                            });
                            break;
                        }
                        case 'log':
                            addLog(data);
                            break;
                        case 'progress': {
                            // Sync tasks are marked as 'isHidden'
                            if (data.isHidden) {
                                // Only update transfer store for sync tasks (optional, maybe we don't even want them in the transfer list?)
                                // For now, let's keep them in the store but flagged, so components can filter them out.
                                updateTransfer(data.fileId, {
                                    id: data.fileId,
                                    name: data.file,
                                    size: data.size,
                                    progress: data.percent,
                                    speed: data.speed || 0,
                                    status: data.status || (data.type === 'send' ? 'sending' : 'receiving'),
                                    direction: data.type === 'send' ? 'send' : 'receive',
                                    isHidden: true // Propagate hidden flag
                                });
                                break; // Skip chat message creation
                            }

                            const isNew = !useAppStore.getState().transfers.some(t => t.id === data.fileId);
                            const direction = data.type === 'send' ? 'send' : 'receive';

                            updateTransfer(data.fileId, {
                                id: data.fileId,
                                name: data.file,
                                size: data.size, // Use byte size instead of chunk count
                                progress: data.percent,
                                speed: data.speed || 0,
                                status: data.status || (direction === 'send' ? 'sending' : 'receiving'),
                                direction
                            });

                            // 如果是新任务且是接收到的，自动添加到聊天记录
                            if (isNew) {
                                // Log the start of the transfer
                                addLog({
                                    timestamp: Date.now(),
                                    level: 'info',
                                    tag: 'FILE',
                                    message: `Started ${direction}: ${data.file} (${(data.size / 1024).toFixed(1)} KB)`
                                });

                                if (direction === 'receive') {
                                    addMessage({
                                        id: `msg_${data.fileId}`,
                                        from: 'remote',
                                        type: 'file',
                                        content: data.file,
                                        transferId: data.fileId,
                                        timestamp: new Date().toISOString()
                                    });
                                }
                            }
                            break;
                        }
                        case 'complete':
                            updateTransfer(data.fileId, {
                                progress: 100,
                                speed: 0,
                                status: 'completed',
                                fullPath: data.fullPath
                            });
                            if (!data.isHidden) {
                                addLog({ timestamp: Date.now(), level: 'info', tag: 'FILE', message: `Transfer complete: ${data.file}` });
                            }
                            break;
                        case 'error':
                            if (data.fileId) {
                                updateTransfer(data.fileId, {
                                    status: 'failed',
                                    error: data.message
                                });
                            }
                            addLog({ timestamp: Date.now(), level: 'error', tag: data.fileId ? 'FILE' : 'SYSTEM', message: data.message });
                            break;
                        case 'cancelled':
                            if (data?.resetToAvailable) {
                                updateTransfer(data.fileId, {
                                    status: 'relay_available',
                                    speed: 0,
                                    error: null
                                });
                            } else {
                                updateTransfer(data.fileId, {
                                    status: 'failed',
                                    error: '已取消'
                                });
                            }
                            addLog({ timestamp: Date.now(), level: 'warn', tag: 'FILE', message: `Transfer cancelled: ${data.fileId}` });
                            break;
                        case 'sync_discovery':
                            setDiscoveredShares(data);
                            addLog({
                                timestamp: Date.now(),
                                level: 'info',
                                tag: 'SYNC',
                                message: `Discovered ${Object.keys(data).length} remote shares`
                            });
                            break;
                        case 'remote_services':
                            if (setRemoteServices) {
                                setRemoteServices(data);
                            }
                            break;
                        default:
                            console.log('Unknown message type:', type);
                    }
                } catch (e) {
                    console.error('Failed to parse WebSocket message:', e);
                }
            };

            ws.onclose = () => {
                if (isUnmounted) return;

                console.log('WebSocket disconnected, reconnecting...');
                setConnectionStatus({ connected: false, port: null });
                addLog({ timestamp: Date.now(), level: 'warn', tag: 'SYSTEM', message: 'WebSocket disconnected' });
                reconnectTimer = setTimeout(connect, 3000);
            };

            ws.onerror = (err) => {
                if (isUnmounted) return;
                console.error('WebSocket error:', err);
            };
        };

        connect();

        return () => {
            isUnmounted = true;
            wsRef.current = null;
            if (ws) {
                ws.onclose = null; // Prevent onclose from triggering
                ws.close();
            }
            if (reconnectTimer) clearTimeout(reconnectTimer);
        };
    }, [
        setNickname,
        setConnectionStatus,
        setClientIdentity,
        setOnlineNodes,
        setInitialHistory,
        addLog,
        addMessage,
        removeMessage,
        clearMessages,
        updateTransfer,
        setDiscoveredShares,
        setRemoteServices
    ]);

    return null; // This component doesn't render anything
};

export default WebSocketService;
