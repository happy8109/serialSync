import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import { Send, Paperclip, Trash2, Users, ChevronUp, Loader2 } from 'lucide-react';
import useAppStore from '../../store/appStore';
import { cn } from '../../lib/utils';
import ChatMessage from './ChatMessage';
import FileBubble from './FileBubble';

const ChatView = () => {
    const {
        messages,
        addMessage,
        removeMessage,
        clearMessages,
        prependHistory,
        historyHasMore,
        historyNextBefore,
        historyLoaded,
        historyLoading,
        setHistoryLoading,
        nickname,
        setNickname,
        clientIdentity,
        onlineNodes
    } = useAppStore();

    const [input, setInput] = useState('');
    const [isDragging, setIsDragging] = useState(false);
    const [showUserList, setShowUserList] = useState(true);
    const messagesEndRef = useRef(null);
    const scrollContainerRef = useRef(null);
    const textareaRef = useRef(null);
    const fileInputRef = useRef(null);
    const lastTailIdRef = useRef(null);

    const totalOnlineUsers = useMemo(
        () => onlineNodes.reduce((sum, node) => sum + (Array.isArray(node.users) ? node.users.length : 0), 0),
        [onlineNodes]
    );

    const scrollToBottom = (behavior = "smooth") => {
        messagesEndRef.current?.scrollIntoView({ behavior });
    };

    // 仅在首次加载或尾部新增消息时滚到底部，避免向上翻页加载历史时跳回底部
    useEffect(() => {
        const tailId = messages.length > 0 ? messages[messages.length - 1].id : null;
        if (tailId && tailId !== lastTailIdRef.current) {
            const behavior = lastTailIdRef.current === null ? 'auto' : 'smooth';
            lastTailIdRef.current = tailId;
            scrollToBottom(behavior);
        } else if (!tailId) {
            lastTailIdRef.current = null;
        }
    }, [messages]);

    const isOwnMessage = useCallback((msg) => {
        if (!msg) return false;
        if (msg.from === 'local') return true;
        const s = msg.sender;
        if (!s || !clientIdentity?.nodeId) return false;
        if (s.nodeId !== clientIdentity.nodeId) return false;
        if (s.ip && clientIdentity.ip) {
            return s.ip === clientIdentity.ip;
        }
        return true;
    }, [clientIdentity]);

    const handleLoadMore = async () => {
        if (!historyHasMore || historyLoading || !historyNextBefore) return;
        const container = scrollContainerRef.current;
        const prevScrollHeight = container ? container.scrollHeight : 0;
        const prevScrollTop = container ? container.scrollTop : 0;

        setHistoryLoading(true);
        try {
            const res = await fetch(`/api/chat/history?limit=10&before=${encodeURIComponent(historyNextBefore)}`);
            const json = await res.json();
            if (json && json.success && json.data) {
                prependHistory(json.data);
                requestAnimationFrame(() => {
                    if (container) {
                        const diff = container.scrollHeight - prevScrollHeight;
                        container.scrollTop = prevScrollTop + diff;
                    }
                });
            } else {
                setHistoryLoading(false);
            }
        } catch (err) {
            console.error('Failed to load earlier messages:', err);
            setHistoryLoading(false);
        }
    };

    const handleSend = async () => {
        if (!input.trim()) return;

        const text = input;
        setInput('');
        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
        }

        try {
            const res = await fetch('/api/send/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    text,
                    sender: { nickname }
                })
            });
            const result = await res.json();
            if (result && result.success && result.message) {
                addMessage(result.message);
            }
        } catch (err) {
            console.error('Failed to send message:', err);
        }
    };

    const handleFileSelect = async (files) => {
        if (!files || files.length === 0) return;

        for (const file of files) {
            const formData = new FormData();
            formData.append('file', file);
            formData.append('nickname', nickname || '');

            try {
                const response = await fetch('/api/send/file', {
                    method: 'POST',
                    body: formData
                });
                const result = await response.json();

                if (result.success && result.message) {
                    addMessage(result.message);
                }
            } catch (err) {
                console.error('Failed to send file:', err);
            }
        }
    };

    const handleDeleteMessage = async (msg) => {
        if (!msg || !msg.id) return;
        if (!window.confirm('确定删除这条消息吗？（全网同步撤回）')) return;

        try {
            const res = await fetch(`/api/chat/messages/${encodeURIComponent(msg.id)}`, {
                method: 'DELETE'
            });
            const result = await res.json();
            if (result && result.success) {
                removeMessage(msg.id);
            }
        } catch (err) {
            console.error('Failed to delete message:', err);
        }
    };

    const handleClearHistory = async () => {
        if (!window.confirm('确定清空聊天记录？')) return;
        try {
            await fetch('/api/chat/history', { method: 'DELETE' });
            clearMessages();
        } catch (err) {
            console.error('Failed to clear chat history:', err);
        }
    };

    const handleMentionUser = (mentionTarget) => {
        if (!mentionTarget) return;
        const escaped = mentionTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const duplicateRegex = new RegExp(`(^|\\s)@${escaped}(?=\\s|$)`);
        if (duplicateRegex.test(input)) {
            textareaRef.current?.focus();
            return;
        }

        const mentionText = `@${mentionTarget} `;
        const el = textareaRef.current;

        if (el && typeof el.selectionStart === 'number') {
            const start = el.selectionStart;
            const end = el.selectionEnd;
            const prefixSpace = start > 0 && !/\s/.test(input[start - 1]) ? ' ' : '';
            const insertStr = prefixSpace + mentionText;
            const nextVal = input.slice(0, start) + insertStr + input.slice(end);
            setInput(nextVal);
            requestAnimationFrame(() => {
                el.focus();
                const cursor = start + insertStr.length;
                el.setSelectionRange(cursor, cursor);
                el.style.height = 'auto';
                el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
            });
        } else {
            setInput(prev => (prev ? `${prev}${/\s$/.test(prev) ? '' : ' '}${mentionText}` : mentionText));
            requestAnimationFrame(() => textareaRef.current?.focus());
        }
    };

    const handleKeyDown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSend();
        }
    };

    const handleInput = (e) => {
        const target = e.target;
        target.style.height = 'auto';
        const newHeight = Math.min(target.scrollHeight, 150);
        target.style.height = `${newHeight}px`;
        target.style.overflowY = target.scrollHeight > 150 ? 'auto' : 'hidden';
        setInput(target.value);
    };

    // Drag and Drop handlers
    const onDragOver = useCallback((e) => {
        e.preventDefault();
        setIsDragging(true);
    }, []);

    const onDragLeave = useCallback((e) => {
        e.preventDefault();
        setIsDragging(false);
    }, []);

    const onDrop = useCallback((e) => {
        e.preventDefault();
        setIsDragging(false);
        const files = Array.from(e.dataTransfer.files);
        handleFileSelect(files);
    }, [nickname]);

    return (
        <div
            className="flex flex-col h-full bg-background min-h-0 relative"
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
        >
            {/* Header */}
            <div className="px-4 py-3 border-b border-border bg-card/30 flex justify-between items-center shrink-0">
                <div className="text-sm font-bold flex items-center gap-2">
                    <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse"></div>
                    串口对话
                </div>
                <div className="flex items-center gap-2">
                    <input
                        type="text"
                        value={nickname}
                        onChange={(e) => setNickname(e.target.value)}
                        placeholder="设置聊天昵称..."
                        className="bg-input text-foreground border border-border text-xs px-2.5 py-1 rounded-md max-w-[140px] focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary shadow-sm"
                    />
                    <button
                        type="button"
                        onClick={() => setShowUserList(v => !v)}
                        className={cn(
                            "flex items-center gap-1 px-2 py-1 rounded-md text-xs border transition-colors",
                            showUserList
                                ? "bg-primary/10 text-primary border-primary/30"
                                : "bg-muted/50 text-muted-foreground border-border hover:text-foreground"
                        )}
                        title={showUserList ? "收起在线列表" : "展开在线列表"}
                    >
                        <Users size={13} />
                        <span>在线 {totalOnlineUsers}</span>
                    </button>
                    <button
                        type="button"
                        onClick={handleClearHistory}
                        className="p-1.5 text-muted-foreground hover:text-red-400 hover:bg-red-400/10 rounded-md transition-all"
                        title="清空记录"
                    >
                        <Trash2 size={16} />
                    </button>
                </div>
            </div>

            {/* Drag Overlay */}
            {isDragging && (
                <div className="absolute inset-x-2 inset-y-2 z-50 bg-primary/10 border-2 border-dashed border-primary rounded-xl flex items-center justify-center backdrop-blur-[2px] pointer-events-none">
                    <div className="bg-primary text-primary-foreground px-6 py-3 rounded-full shadow-lg font-medium animate-bounce flex items-center gap-2">
                        <Paperclip size={20} />
                        松开鼠标发送文件
                    </div>
                </div>
            )}

            {/* Main Chat Body + Collapsible Online Users Sidebar */}
            <div className="flex-1 flex min-h-0 overflow-hidden">
                {/* Left: Message Stream + Input */}
                <div className="flex-1 flex flex-col min-w-0 min-h-0">
                    {/* Message List */}
                    <div
                        ref={scrollContainerRef}
                        className="flex-1 overflow-y-auto px-4 py-4 scrollbar-thin scrollbar-thumb-border"
                    >
                        {historyHasMore && (
                            <div className="flex justify-center mb-4">
                                <button
                                    type="button"
                                    disabled={historyLoading}
                                    onClick={handleLoadMore}
                                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs bg-muted/60 hover:bg-muted text-muted-foreground hover:text-foreground border border-border/60 transition-colors disabled:opacity-50"
                                >
                                    {historyLoading ? (
                                        <>
                                            <Loader2 size={12} className="animate-spin" />
                                            <span>加载中...</span>
                                        </>
                                    ) : (
                                        <>
                                            <ChevronUp size={13} />
                                            <span>加载更早的 10 条消息</span>
                                        </>
                                    )}
                                </button>
                            </div>
                        )}

                        {!historyHasMore && historyLoaded && messages.length > 0 && (
                            <div className="text-center text-[11px] text-muted-foreground/40 mb-4 select-none">
                                已显示全部历史消息
                            </div>
                        )}

                        {messages.length === 0 && (
                            <div className="text-muted-foreground text-center mt-20 opacity-30 select-none">
                                <div className="mb-2">暂时没有消息</div>
                                <div className="text-[10px] uppercase tracking-widest">Connect to start chatting</div>
                            </div>
                        )}

                        {messages.map((msg) => {
                            const isOwn = isOwnMessage(msg);
                            return (
                                <ChatMessage
                                    key={msg.id}
                                    message={msg}
                                    isOwn={isOwn}
                                    onDelete={isOwn && msg.from !== 'system' ? handleDeleteMessage : undefined}
                                >
                                    {msg.type === 'file' ? (
                                        <FileBubble
                                            transferId={msg.transferId}
                                            fileMeta={msg.fileMeta}
                                            isLocal={isOwn}
                                        />
                                    ) : (
                                        <div className="whitespace-pre-wrap break-all leading-relaxed">
                                            {msg.text || msg.content}
                                        </div>
                                    )}
                                </ChatMessage>
                            );
                        })}
                        <div ref={messagesEndRef} />
                    </div>

                    {/* Input Area */}
                    <div className="p-4 border-t border-border bg-card/30">
                        <div className="flex items-end gap-2 max-w-5xl">
                            <div className="flex-1 relative group">
                                <textarea
                                    ref={textareaRef}
                                    value={input}
                                    onChange={handleInput}
                                    onKeyDown={handleKeyDown}
                                    placeholder="输入消息... (Shift+Enter 换行)"
                                    maxLength={10000}
                                    className="w-full bg-input text-foreground rounded-xl p-3 min-h-[44px] max-h-[150px] resize-none focus:outline-none focus:ring-2 focus:ring-primary/20 border border-border shadow-inner text-sm leading-relaxed block overflow-hidden hover:overflow-y-auto focus:overflow-y-auto transition-all"
                                    rows={1}
                                />
                                {input.length > 1000 && (
                                    <div className="absolute right-3 bottom-2 text-[10px] text-muted-foreground bg-background/80 px-1 rounded pointer-events-none">
                                        {input.length} / 10000
                                    </div>
                                )}
                            </div>

                            <button
                                onClick={handleSend}
                                disabled={!input.trim()}
                                className={cn(
                                    "h-[44px] w-[44px] flex items-center justify-center rounded-xl transition-all shrink-0",
                                    input.trim()
                                        ? "bg-blue-600 text-white shadow-lg shadow-blue-600/20 hover:bg-blue-700 hover:scale-105 active:scale-95"
                                        : "bg-muted text-muted-foreground cursor-not-allowed"
                                )}
                            >
                                <Send size={18} />
                            </button>

                            <button
                                onClick={() => fileInputRef.current?.click()}
                                className="h-[44px] w-[44px] flex items-center justify-center bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground rounded-xl transition-all shrink-0"
                                title="选择文件"
                            >
                                <Paperclip size={20} />
                            </button>
                            <input
                                type="file"
                                ref={fileInputRef}
                                onChange={(e) => {
                                    handleFileSelect(Array.from(e.target.files));
                                    e.target.value = ''; // Reset input to allow selecting same file again
                                }}
                                className="hidden"
                                multiple
                            />
                        </div>
                    </div>
                </div>

                {/* Right: Collapsible Online Nodes & Users Sidebar */}
                {showUserList && (
                    <aside className="w-48 shrink-0 border-l border-border bg-card/20 flex flex-col min-h-0">
                        <div className="px-3 py-2 border-b border-border/60 text-[11px] font-semibold text-muted-foreground flex items-center justify-between">
                            <span>在线节点 ({onlineNodes.length})</span>
                        </div>
                        <div className="flex-1 overflow-y-auto p-2 space-y-3 scrollbar-thin scrollbar-thumb-border">
                            {onlineNodes.length === 0 ? (
                                <div className="text-[11px] text-muted-foreground/50 text-center py-4">
                                    暂无在线节点
                                </div>
                            ) : (
                                onlineNodes.map((node) => {
                                    const users = Array.isArray(node.users) ? node.users : [];
                                    return (
                                        <div key={node.nodeId || node.nodeName} className="space-y-1">
                                            <div className="flex items-center gap-1.5 px-1.5 py-0.5 text-xs font-medium text-foreground/90">
                                                <span className="w-1.5 h-1.5 rounded-full bg-green-500 shrink-0"></span>
                                                <span className="truncate" title={node.nodeId ? `${node.nodeName} (${node.nodeId})` : node.nodeName}>
                                                    {node.nodeName}
                                                </span>
                                                {node.isLocal && (
                                                    <span className="text-[9px] px-1 rounded bg-primary/15 text-primary shrink-0">
                                                        本机
                                                    </span>
                                                )}
                                            </div>
                                            <div className="pl-2 space-y-0.5">
                                                {users.length === 0 ? (
                                                    <div className="text-[11px] text-muted-foreground/45 px-1.5 py-0.5">
                                                        暂无打开页面
                                                    </div>
                                                ) : (
                                                    users.map((user, idx) => {
                                                        const nick = (user.nickname || '').trim();
                                                        const ip = (user.ip || '').trim();
                                                        const mentionTarget = nick || ip;
                                                        const isSelf = Boolean(node.isLocal && clientIdentity?.ip && ip === clientIdentity.ip);

                                                        const labelContent = (
                                                            <>
                                                                <span className="truncate flex-1 min-w-0">
                                                                    {nick ? (
                                                                        <>
                                                                            <span>{nick}</span>
                                                                            {ip && (
                                                                                <span className="text-[10px] text-muted-foreground/60 font-mono ml-1">
                                                                                    ({ip})
                                                                                </span>
                                                                            )}
                                                                        </>
                                                                    ) : (
                                                                        <span className="font-mono text-[11px]">
                                                                            {ip || '访客'}
                                                                        </span>
                                                                    )}
                                                                </span>
                                                                {isSelf && (
                                                                    <span className="text-[10px] text-muted-foreground/60 shrink-0">
                                                                        我
                                                                    </span>
                                                                )}
                                                            </>
                                                        );

                                                        if (isSelf || !mentionTarget) {
                                                            return (
                                                                <div
                                                                    key={`${ip || nick}_${idx}`}
                                                                    className="w-full text-left flex items-center justify-between gap-1 px-1.5 py-1 rounded text-xs text-muted-foreground/80 cursor-default select-none"
                                                                >
                                                                    {labelContent}
                                                                </div>
                                                            );
                                                        }

                                                        return (
                                                            <button
                                                                key={`${ip || nick}_${idx}`}
                                                                type="button"
                                                                onClick={() => handleMentionUser(mentionTarget)}
                                                                className="w-full text-left flex items-center justify-between gap-1 px-1.5 py-1 rounded text-xs text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
                                                            >
                                                                {labelContent}
                                                            </button>
                                                        );
                                                    })
                                                )}
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </aside>
                )}
            </div>
        </div>
    );
};

export default ChatView;
