import React, { useState } from 'react';
import { Settings, Cable, MessageSquare, Server } from 'lucide-react';
import useAppStore from '../store/appStore';
import { cn } from '../lib/utils';
import SettingsModal from '../features/settings/SettingsModal';

const MainLayout = ({ children, activeTab = 'chat', onTabChange }) => {
    const { isConnected, linkReady, port, baudRate, stats, config, relayStatus } = useAppStore();
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);

    const relayReady = Boolean(relayStatus?.relayReady);
    const isOnline = linkReady || relayReady;

    // 三态指示器: 绿(串口或LAN对端就绪) / 橙(仅串口打开但无任何对端在线) / 红(完全离线)
    const indicatorClass = isOnline
        ? "bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.4)]"
        : (isConnected
            ? "bg-orange-500 shadow-[0_0_8px_rgba(249,115,22,0.4)]"
            : "bg-red-500");

    let statusLabel = 'DISCONNECTED';
    let fullStatusLabel = 'DISCONNECTED';
    let baudLabel = 'Disconnected';
    if (isConnected && linkReady) {
        statusLabel = relayReady ? `${port} · LAN` : port;
        fullStatusLabel = relayReady ? `${port} · LAN 中继在线` : port;
        baudLabel = baudRate ? `${baudRate} bps` : '-- bps';
    } else if (relayReady) {
        statusLabel = 'LAN 中继在线';
        fullStatusLabel = 'LAN 中继在线';
        baudLabel = isConnected
            ? `${port} · ${baudRate ? `${baudRate} bps` : '-- bps'}`
            : '无串口';
    } else if (isConnected) {
        statusLabel = `${port} (等待对端)`;
        fullStatusLabel = statusLabel;
        baudLabel = baudRate ? `${baudRate} bps` : '-- bps';
    }

    const statusTooltip = isConnected
        ? `${fullStatusLabel} | ${baudLabel} | RX: ${(stats.rxBytes / 1024).toFixed(1)} KB | TX: ${(stats.txBytes / 1024).toFixed(1)} KB${stats.crcErrors > 0 ? ` | ERR: ${stats.crcErrors}` : ''}`
        : `${fullStatusLabel} | ${baudLabel}`;

    return (
        <div className="h-screen overflow-y-auto bg-muted/20 text-foreground font-sans scrollbar-thin scrollbar-thumb-border scrollbar-track-transparent scrollbar-gutter-both">
            <div className="max-w-6xl mx-auto w-full min-h-full flex flex-col border-x border-border bg-background shadow-sm">
                {/* Header */}
                <header className="h-16 border-b border-border bg-card px-4 grid grid-cols-[1fr_auto_1fr] items-center gap-2 shrink-0">
                    <div className="flex items-center gap-2.5 min-w-0 justify-self-start">
                        <div className="w-7 h-7 bg-primary rounded-lg flex items-center justify-center text-primary-foreground shadow-sm shrink-0">
                            <Cable size={17} />
                        </div>
                        <div className="flex items-center gap-2 min-w-0">
                            <h1 className="font-bold text-base tracking-tight shrink-0">SerialSync</h1>
                            <span className="text-[11px] font-normal text-muted-foreground shrink-0">v{__APP_VERSION__}</span>
                            {config?.identity?.nodeName && (
                                <span
                                    className="inline-flex items-center gap-1.5 h-7 px-2 rounded-md bg-muted/40 border border-border/60 text-[11px] min-w-0"
                                    title={config?.identity?.nodeId ? `${config.identity.nodeName} | 物理真ID (不可变): ${config.identity.nodeId}` : config.identity.nodeName}
                                >
                                    <span className="font-medium text-primary truncate">{config.identity.nodeName}</span>
                                    {config?.identity?.nodeId && (
                                        <>
                                            <span className="w-px h-3 bg-border/60 shrink-0"></span>
                                            <span className="font-mono text-[10px] text-muted-foreground shrink-0">
                                                {config.identity.nodeId}
                                            </span>
                                        </>
                                    )}
                                </span>
                            )}
                        </div>
                    </div>

                    {onTabChange ? (
                        <div className="justify-self-center flex items-center p-0.5 rounded-lg bg-muted/60 border border-border/60 shrink-0">
                            <button
                                type="button"
                                onClick={() => onTabChange('chat')}
                                className={cn(
                                    "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium transition-all",
                                    activeTab === 'chat'
                                        ? "bg-background text-foreground shadow-sm border border-border/50"
                                        : "text-muted-foreground hover:text-foreground"
                                )}
                            >
                                <MessageSquare size={14} />
                                <span>聊天</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => onTabChange('tools')}
                                className={cn(
                                    "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium transition-all",
                                    activeTab === 'tools'
                                        ? "bg-background text-foreground shadow-sm border border-border/50"
                                        : "text-muted-foreground hover:text-foreground"
                                )}
                            >
                                <Server size={14} />
                                <span>API 服务</span>
                            </button>
                        </div>
                    ) : <div />}

                    <div className="flex items-center gap-2 shrink-0 justify-self-end">
                        <div
                            className="inline-flex items-center gap-2 h-7 px-2.5 rounded-md bg-muted/40 border border-border/60 text-[11px] font-mono text-muted-foreground"
                            title={statusTooltip}
                        >
                            <div
                                className={cn(
                                    "w-2 h-2 rounded-full transition-colors shrink-0",
                                    indicatorClass
                                )}
                            />
                            <span className="font-medium text-foreground/90 whitespace-nowrap">
                                {statusLabel}
                            </span>
                            <span className="hidden sm:inline w-px h-3 bg-border/60 shrink-0"></span>
                            <span className="hidden sm:inline text-muted-foreground/80 whitespace-nowrap">
                                {baudLabel}
                            </span>
                            {isConnected && (
                                <span className="hidden xl:inline-flex items-center gap-1.5 whitespace-nowrap">
                                    <span className="w-px h-3 bg-border/60 shrink-0"></span>
                                    <span className="text-green-600 dark:text-green-400">↓{(stats.rxBytes / 1024).toFixed(1)}K</span>
                                    <span className="text-blue-600 dark:text-blue-400">↑{(stats.txBytes / 1024).toFixed(1)}K</span>
                                    {stats.crcErrors > 0 && (
                                        <span className="text-red-500">E:{stats.crcErrors}</span>
                                    )}
                                </span>
                            )}
                        </div>

                        <button
                            onClick={() => setIsSettingsOpen(true)}
                            className="p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted rounded-md transition-colors"
                            title="设置"
                        >
                            <Settings size={18} />
                        </button>
                    </div>
                </header>

                {/* Main Content Area */}
                <main className="flex-1 min-h-0 relative flex flex-col">
                    {children}
                </main>
            </div>

            <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} />
        </div>
    );
};

export default MainLayout;
