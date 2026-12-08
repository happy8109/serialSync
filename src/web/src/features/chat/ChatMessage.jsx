import React from 'react';
import { Trash2 } from 'lucide-react';
import { cn } from '../../lib/utils';

const ChatMessage = ({ message, isOwn = false, onDelete, children }) => {
    const isLocal = isOwn || message.from === 'local';
    const isSystem = message.from === 'system';

    if (isSystem) {
        return (
            <div className="flex justify-center my-2">
                <span className="text-[10px] uppercase tracking-wider text-muted-foreground bg-muted/30 px-2 py-0.5 rounded-full font-mono">
                    {message.text || message.content}
                </span>
            </div>
        );
    }

    const getSenderName = () => {
        const sender = message.sender;
        if (!sender) return 'Remote';
        const nick = sender.nickname || sender.ip || '';
        if (nick && sender.nodeName) {
            return `[${sender.nodeName}] ${nick}`;
        }
        return nick || sender.nodeName || 'Remote';
    };

    return (
        <div className={cn(
            "group flex flex-col mb-4",
            isLocal ? "items-end" : "items-start"
        )}>
            <div className={cn(
                "flex items-center gap-2 mb-1 px-1",
                isLocal ? "flex-row-reverse" : "flex-row"
            )}>
                {!isLocal && (
                    <span className="text-xs font-bold text-muted-foreground/70">
                        {getSenderName()}
                    </span>
                )}
                <span className="text-[10px] text-muted-foreground/50">
                    {new Date(message.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
            </div>

            <div className={cn(
                "flex items-center gap-1.5 max-w-[85%]",
                isLocal ? "justify-end" : "justify-start"
            )}>
                {isLocal && onDelete && (
                    <button
                        type="button"
                        onClick={() => onDelete(message)}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 text-muted-foreground/60 hover:text-red-500 hover:bg-red-500/10 rounded transition-all shrink-0"
                        title="删除此条消息"
                    >
                        <Trash2 size={13} />
                    </button>
                )}

                <div className={cn(
                    "min-w-0 rounded-2xl px-4 py-2.5 shadow-sm text-sm transition-all",
                    isLocal
                        ? "bg-blue-500 text-white rounded-tr-none hover:bg-blue-400 shadow-blue-600/10"
                        : "bg-card border border-border text-foreground rounded-tl-none hover:bg-card/80"
                )}>
                    {children}
                </div>
            </div>
        </div>
    );
};

export default ChatMessage;
