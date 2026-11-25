import React, { useState } from 'react';
import { Settings, Activity, Zap, Cpu, Cable } from 'lucide-react';
import useAppStore from '../store/appStore';
import { cn } from '../lib/utils';
import SettingsModal from '../features/settings/SettingsModal';

const MainLayout = ({ children }) => {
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
    let baudLabel = 'Disconnected';
    if (isConnected && linkReady) {
        statusLabel = relayReady ? `${port} · LAN 中继在线` : port;
        baudLabel = baudRate ? `${baudRate} bps` : '-- bps';
    } else if (relayReady) {
        statusLabel = 'LAN 中继在线';
        baudLabel = isConnected
            ? `${port} · ${baudRate ? `${baudRate} bps` : '-- bps'}`
            : '无串口';
    } else if (isConnected) {
        statusLabel = `${port} (等待对端)`;
        baudLabel = baudRate ? `${baudRate} bps` : '-- bps';
    }

    return (
        <div className="flex flex-col h-screen bg-background text-foreground overflow-hidden font-sans">
            {/* Header */}
            <header className="h-14 border-b border-border bg-card flex items-center justify-between px-4 shrink-0 shadow-sm z-10">
                <div className="flex items-center gap-3">
                    <div className="w-8 h-8 bg-primary rounded-lg flex items-center justify-center text-primary-foreground shadow-sm">
                        <Cable size={20} />
                    </div>
                    <div className="flex items-center gap-2">
                        <h1 className="font-bold text-lg tracking-tight">SerialSync</h1>
                        <span className="text-xs font-normal text-muted-foreground">v{__APP_VERSION__}</span>
                        {config?.identity?.nodeName && (
                            <span
                                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-medium bg-primary/10 text-primary border border-primary/20"
                                title={config?.identity?.nodeId ? `物理真ID (不可变): ${config.identity.nodeId}` : undefined}
                            >
                                <span>{config.identity.nodeName}</span>
                                {config?.identity?.nodeId && (
                                    <span className="font-mono text-[10px] opacity-65 font-normal">
                                        ({config.identity.nodeId})
                                    </span>
                                )}
                            </span>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-4">
                    <div className="flex items-center gap-4 text-xs font-mono text-muted-foreground">
                        {isConnected && (
                            <>
                                <div className="flex items-center gap-3 px-2 py-1 bg-muted/30 rounded border border-border/30">
                                    <span className="flex items-center gap-1">
                                        <span className="text-green-500">RX:</span> {(stats.rxBytes / 1024).toFixed(1)} KB
                                    </span>
                                    <span className="w-px h-3 bg-border/50"></span>
                                    <span className="flex items-center gap-1">
                                        <span className="text-blue-500">TX:</span> {(stats.txBytes / 1024).toFixed(1)} KB
                                    </span>
                                    {stats.crcErrors > 0 && (
                                        <>
                                            <span className="w-px h-3 bg-border/50"></span>
                                            <span className="text-red-500">ERR: {stats.crcErrors}</span>
                                        </>
                                    )}
                                </div>
                            </>
                        )}
                        <div className="flex items-center gap-2 px-3 py-1.5 bg-muted/50 rounded-full border border-border/50">
                            <div
                                className={cn(
                                    "w-2.5 h-2.5 rounded-full transition-colors",
                                    indicatorClass
                                )}
                            />
                            <span className="font-medium">
                                {statusLabel}
                            </span>
                            <span className="w-px h-3 bg-border/50 mx-1"></span>
                            <span className="text-muted-foreground/70">
                                {baudLabel}
                            </span>
                        </div>
                    </div>

                    <button
                        onClick={() => setIsSettingsOpen(true)}
                        className="p-2 text-muted-foreground hover:text-foreground hover:bg-muted rounded-md transition-colors"
                        title="设置"
                    >
                        <Settings size={20} />
                    </button>
                </div>
            </header>

            {/* Main Content Area */}
            <main className="flex-1 min-h-0 relative">
                {children}
            </main>

            <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} />
        </div>
    );
};

export default MainLayout;
