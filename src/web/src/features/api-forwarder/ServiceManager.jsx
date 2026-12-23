import React, { useState, useEffect, useMemo } from 'react';
import { Globe, RefreshCw, Server, Play, Activity, Database, ArrowRight, Plus, Copy, Check, Trash2, Edit2, Link2, Square, ChevronDown, ChevronRight, Network } from 'lucide-react';
import { cn } from '../../lib/utils';

import useAppStore from '../../store/appStore';

export default function ServiceManager() {
    const { addLog, remoteServices, setRemoteServices } = useAppStore();
    const [localServices, setLocalServices] = useState([]);
    const [loading, setLoading] = useState(false);
    const [querying, setQuerying] = useState(false);

    // Add/Edit Service Modal State
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [editingServiceId, setEditingServiceId] = useState(null); // If set, we are editing
    const [newService, setNewService] = useState({
        id: '',
        name: '',
        description: '',
        endpoint: 'http://localhost:8080/api/example',
        mode: 'transparent',
        method: 'GET',
        enabled: true
    });

    // Call Result Modal State
    const [callResult, setCallResult] = useState(null);
    const [callingServiceId, setCallingServiceId] = useState(null);

    // Copy Feedback State
    const [copiedId, setCopiedId] = useState(null);

    // Virtual Ports State
    const [virtualPorts, setVirtualPorts] = useState([]);
    const [bindModal, setBindModal] = useState(null); // { serviceId, port, error }

    // Remote Service Group Collapse State
    const [collapsedGroups, setCollapsedGroups] = useState({});

    const toggleGroup = (groupKey) => {
        setCollapsedGroups(prev => ({ ...prev, [groupKey]: !prev[groupKey] }));
    };

    const localNodeIp = useMemo(() => {
        const hit = localServices.find(s => s.nodeIp);
        return hit ? hit.nodeIp : '';
    }, [localServices]);

    const groupedLocalServices = useMemo(() => {
        const groups = new Map();
        for (const service of localServices) {
            const host = service.targetHost || service.nodeIp || '127.0.0.1';
            if (!groups.has(host)) {
                groups.set(host, { host, services: [] });
            }
            groups.get(host).services.push(service);
        }
        return Array.from(groups.values()).sort((a, b) => {
            if (localNodeIp) {
                if (a.host === localNodeIp && b.host !== localNodeIp) return -1;
                if (b.host === localNodeIp && a.host !== localNodeIp) return 1;
            }
            return a.host.localeCompare(b.host, undefined, { numeric: true, sensitivity: 'base' });
        });
    }, [localServices, localNodeIp]);

    const groupedRemoteServices = useMemo(() => {
        const groups = new Map();
        for (const service of remoteServices) {
            const key = service.nodeId || service.targetNode || service.nodeName;
            if (!groups.has(key)) {
                groups.set(key, {
                    key,
                    nodeName: service.nodeName,
                    nodeId: service.nodeId || '',
                    nodeIp: service.nodeIp || '',
                    services: []
                });
            }
            const group = groups.get(key);
            if (!group.nodeIp && service.nodeIp) {
                group.nodeIp = service.nodeIp;
            }
            group.services.push(service);
        }
        return Array.from(groups.values())
            .map(group => {
                const ipMap = new Map();
                for (const service of group.services) {
                    const host = service.targetHost || service.nodeIp || group.nodeIp || '未知主机';
                    if (!ipMap.has(host)) {
                        ipMap.set(host, { host, services: [] });
                    }
                    ipMap.get(host).services.push(service);
                }
                const ipGroups = Array.from(ipMap.values()).sort((a, b) => {
                    if (group.nodeIp) {
                        if (a.host === group.nodeIp && b.host !== group.nodeIp) return -1;
                        if (b.host === group.nodeIp && a.host !== group.nodeIp) return 1;
                    }
                    return a.host.localeCompare(b.host, undefined, { numeric: true, sensitivity: 'base' });
                });
                return { ...group, ipGroups };
            })
            .sort((a, b) => {
                const cmp = a.nodeName.localeCompare(b.nodeName, undefined, { sensitivity: 'base' });
                return cmp !== 0 ? cmp : a.key.localeCompare(b.key);
            });
    }, [remoteServices]);

    const getNextAvailablePort = (basePort = 18080) => {
        const used = new Set(virtualPorts.map(v => Number(v.port)));
        let p = basePort;
        while (used.has(p) && p < 65535) p++;
        return String(p);
    };

    useEffect(() => {
        fetchLocalServices();
        fetchRemoteServices(); // Load cached
        fetchVirtualPorts();
        handleQueryRemote(); // Auto-trigger discovery

        // 自动轮询刷新状态
        const timer = setInterval(() => {
            fetchLocalServices();
            fetchRemoteServices();
            fetchVirtualPorts();
        }, 5000);

        return () => clearInterval(timer);
    }, []);

    const fetchVirtualPorts = async () => {
        try {
            const res = await fetch('/api/services/virtual-ports');
            const data = await res.json();
            if (data.success) setVirtualPorts(data.data || []);
        } catch (e) {
            console.error(e);
        }
    };

    const handleStartVirtualPort = async () => {
        if (!bindModal || !bindModal.port) return;
        const portNum = Number(bindModal.port);
        const conflict = virtualPorts.find(v => Number(v.port) === portNum);
        if (conflict) {
            setBindModal({ ...bindModal, error: `端口 ${portNum} 已被 [${conflict.serviceId}] 占用，请更换端口` });
            return;
        }
        try {
            const res = await fetch('/api/services/virtual-ports/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    port: portNum,
                    serviceId: bindModal.serviceId,
                    type: bindModal.type || 'http'
                })
            });
            const data = await res.json();
            if (data.success) {
                setVirtualPorts(data.data || []);
                setBindModal(null);
            } else {
                setBindModal({ ...bindModal, error: data.error || '绑定端口失败' });
            }
        } catch (e) {
            setBindModal({ ...bindModal, error: e.message });
        }
    };

    const handleStopVirtualPort = async (port) => {
        try {
            const res = await fetch('/api/services/virtual-ports/stop', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ port })
            });
            const data = await res.json();
            if (data.success) setVirtualPorts(data.data || []);
        } catch (e) {
            console.error(e);
        }
    };

    const fetchLocalServices = async () => {
        try {
            const res = await fetch('/api/services/local');
            const data = await res.json();
            if (data.success) setLocalServices(data.data);
        } catch (e) {
            console.error(e);
        }
    };

    const fetchRemoteServices = async () => {
        try {
            const res = await fetch('/api/services/remote');
            const data = await res.json();
            if (data.success) setRemoteServices(data.data);
        } catch (e) {
            console.error(e);
        }
    };

    const handleQueryRemote = async () => {
        setQuerying(true);
        addLog({ timestamp: Date.now(), level: 'info', tag: 'API', message: 'Scanning for remote services...' });
        try {
            const res = await fetch('/api/services/remote/query', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            });
            const result = await res.json();
            if (result.success && result.data) {
                setRemoteServices(result.data);
                addLog({ timestamp: Date.now(), level: 'info', tag: 'API', message: `发现 ${result.data.length} 个远程服务` });
            }
        } catch (e) {
            console.error(e);
            addLog({ timestamp: Date.now(), level: 'error', tag: 'API', message: 'Failed to scan remote services' });
        } finally {
            setQuerying(false);
        }
    };

    const handleSaveService = async () => {
        if (!newService.id || !newService.endpoint) return;

        try {
            // Check if renaming: If editing and ID changed, delete the old one first
            if (editingServiceId && editingServiceId !== newService.id) {
                await fetch(`/api/services/local/${editingServiceId}`, {
                    method: 'DELETE'
                });
            }

            await fetch('/api/services/local', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newService)
            });

            addLog({ timestamp: Date.now(), level: 'info', tag: 'API', message: `Registered local service: ${newService.id}` });

            setIsAddModalOpen(false);
            setEditingServiceId(null);
            fetchLocalServices();
            // Reset form
            setNewService({
                id: '',
                name: '',
                description: '',
                endpoint: 'http://localhost:8080/api/example',
                mode: 'exact',
                method: 'GET',
                enabled: true
            });
        } catch (e) {
            console.error(e);
            addLog({ timestamp: Date.now(), level: 'error', tag: 'API', message: `Failed to save service: ${e.message}` });
        }
    };

    const handleEditService = (service) => {
        setNewService({
            id: service.id,
            name: service.name || '',
            description: service.description || '',
            endpoint: service.endpoint || '',
            mode: service.mode || 'exact',
            method: service.method || 'GET',
            enabled: service.enabled !== false
        });
        setEditingServiceId(service.id);
        setIsAddModalOpen(true);
    };

    const handleDeleteService = async (serviceId) => {
        if (!confirm('确定要删除这个服务配置吗?')) return;
        try {
            await fetch(`/api/services/local/${serviceId}`, {
                method: 'DELETE'
            });
            addLog({ timestamp: Date.now(), level: 'warn', tag: 'API', message: `Deleted local service: ${serviceId}` });
            fetchLocalServices();
        } catch (e) {
            console.error(e);
        }
    };

    const handleCallService = async (serviceId) => {
        setCallingServiceId(serviceId);
        setCallResult(null);
        addLog({ timestamp: Date.now(), level: 'info', tag: 'API', message: `Calling remote service: ${serviceId}...` });
        try {
            const res = await fetch(`/api/services/remote/${serviceId}/call`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}) // Default empty params
            });
            const data = await res.json();
            setCallResult(data);
            addLog({ timestamp: Date.now(), level: 'info', tag: 'API', message: `Call success: ${serviceId}` });
        } catch (e) {
            setCallResult({ error: e.message });
            addLog({ timestamp: Date.now(), level: 'error', tag: 'API', message: `Call failed: ${serviceId} - ${e.message}` });
        } finally {
            setCallingServiceId(null);
        }
    };

    const copyToClipboard = (text, id) => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => {
                setCopiedId(id);
                setTimeout(() => setCopiedId(null), 2000);
            }).catch(e => console.error(e));
        } else {
            const textArea = document.createElement('textarea');
            textArea.value = text;
            textArea.style.position = 'fixed';
            textArea.style.left = '-999999px';
            textArea.style.top = '-999999px';
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();
            try {
                document.execCommand('copy');
                setCopiedId(id);
                setTimeout(() => setCopiedId(null), 2000);
            } catch (err) {
                console.error('Fallback copy failed', err);
            }
            document.body.removeChild(textArea);
        }
    };

    const getProxyUrl = (service) => {
        const idToUse = service.globalId || service.id;
        const base = `${window.location.protocol}//${window.location.hostname}:${window.location.port}/api/proxy/${idToUse}`;
        return service.mode === 'transparent' ? `${base}/` : base;
    };

    const renderLocalServiceCard = (service) => (
        <div key={service.id} className="bg-card border border-border/50 rounded-lg p-3 hover:border-blue-500/30 transition-colors group">
            <div className="flex justify-between items-start mb-2">
                <div>
                    <div className="font-medium flex items-center gap-2">
                        {service.name || service.id}
                        {service.enabled ? (
                            service.status === 'offline' ?
                                <span className="w-2 h-2 rounded-full bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.6)]" title="服务异常 (Offline)"></span> :
                                service.status === 'online' ?
                                    <span className="w-2 h-2 rounded-full bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.4)]" title="服务正常 (Online)"></span> :
                                    <span className="w-2 h-2 rounded-full bg-yellow-500" title="检测中..."></span>
                        ) : (
                            <span className="w-2 h-2 rounded-full bg-muted-foreground/50 border border-muted-foreground" title="已禁用"></span>
                        )}
                    </div>
                    <div className="text-xs text-muted-foreground mt-0.5 font-mono">{service.id}</div>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex gap-1">
                        {service.mode === 'transparent' ? (
                            <div className="text-[10px] bg-blue-500/10 border border-blue-500/20 px-1.5 py-0.5 rounded text-blue-500 font-medium">透明反代</div>
                        ) : service.mode === 'tcp' ? (
                            <div className="text-[10px] bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded text-emerald-600 dark:text-emerald-400 font-medium">TCP 隧道</div>
                        ) : (
                            <div className="text-[10px] bg-muted border border-border/50 px-1.5 py-0.5 rounded text-muted-foreground font-medium">{service.method}</div>
                        )}
                    </div>
                    <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        <button
                            onClick={() => handleEditService(service)}
                            className="p-1 hover:bg-muted rounded text-muted-foreground hover:text-foreground"
                            title="编辑"
                        >
                            <Edit2 size={12} />
                        </button>
                        <button
                            onClick={() => handleDeleteService(service.id)}
                            className="p-1 hover:bg-red-500/10 rounded text-muted-foreground hover:text-red-500"
                            title="删除"
                        >
                            <Trash2 size={12} />
                        </button>
                    </div>
                </div>
            </div>
            <div className="text-xs text-muted-foreground truncate" title={service.endpoint}>
                目标地址: {service.endpoint}
            </div>
        </div>
    );

    const renderRemoteServiceCard = (service) => {
        const proxyUrl = getProxyUrl(service);
        const serviceCallId = service.globalId || service.id;
        return (
            <div key={serviceCallId} className="bg-card border border-border/50 rounded-lg p-3 hover:border-orange-500/30 transition-colors flex flex-col gap-3">
                <div className="flex justify-between items-start">
                    <div>
                        <div className="font-medium flex items-center gap-2 text-foreground flex-wrap">
                            {service.enabled ? (
                                service.status === 'offline' ?
                                    <span className="w-2 h-2 rounded-full bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.6)]" title="远程服务异常"></span> :
                                    service.status === 'online' ?
                                        <span className="w-2 h-2 rounded-full bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.4)]" title="远程服务正常"></span> :
                                        <span className="w-2 h-2 rounded-full bg-yellow-500" title="状态未知"></span>
                            ) : (
                                <span className="w-2 h-2 rounded-full bg-muted-foreground/50 border border-muted-foreground" title="远程服务已禁用"></span>
                            )}
                            {service.name || service.id}
                            {service.mode === 'transparent' ? (
                                <span className="ml-1 text-[10px] bg-blue-500/10 border border-blue-500/20 px-1.5 py-0.5 rounded-full text-blue-500 tracking-tighter">透明反代</span>
                            ) : service.mode === 'tcp' ? (
                                <span className="ml-1 text-[10px] bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded-full text-emerald-600 dark:text-emerald-400 tracking-tighter">TCP 隧道</span>
                            ) : (
                                <span className="ml-1 text-[10px] bg-muted border border-border/50 px-1.5 py-0.5 rounded text-muted-foreground font-medium">{service.method || 'GET'}</span>
                            )}
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">{service.description || '暂无描述'}</div>
                    </div>
                    <div className="flex gap-1.5">
                        {service.mode === 'transparent' && (
                            <button
                                onClick={() => setBindModal({ serviceId: serviceCallId, type: 'http', port: getNextAvailablePort(18080), error: '' })}
                                className="px-2 py-1 bg-blue-500/10 hover:bg-blue-500/20 text-blue-500 rounded-md transition-colors text-xs flex items-center gap-1"
                                title="绑定本地独立虚拟端口 (类似 Nginx proxy_pass)"
                            >
                                <Link2 size={13} />
                                绑定端口
                            </button>
                        )}
                        {service.mode === 'tcp' && (
                            <button
                                onClick={() => setBindModal({ serviceId: serviceCallId, type: 'tcp', port: getNextAvailablePort(2222), error: '' })}
                                className="px-2 py-1 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 rounded-md transition-colors text-xs flex items-center gap-1"
                                title="绑定本地 TCP 转发端口 (用于 SSH/RDP 等)"
                            >
                                <Link2 size={13} />
                                绑定端口
                            </button>
                        )}
                        {service.mode !== 'tcp' && (
                            <button
                                onClick={() => handleCallService(serviceCallId)}
                                disabled={callingServiceId === serviceCallId}
                                className="p-1.5 bg-primary/10 hover:bg-primary/20 text-primary rounded-md transition-colors disabled:opacity-50"
                                title="快速测试调用"
                            >
                                {callingServiceId === serviceCallId ?
                                    <Activity size={16} className="animate-spin" /> :
                                    <Play size={16} fill="currentColor" />
                                }
                            </button>
                        )}
                    </div>
                </div>

                {/* 透明反代与 TCP 隧道模式：展示已绑定的虚拟端口 */}
                {(service.mode === 'transparent' || service.mode === 'tcp') && virtualPorts.filter(vp => vp.serviceId === serviceCallId || vp.serviceId === service.id).map(vp => {
                    const vpHost = (window.location.hostname === 'localhost' || window.location.hostname === '::1')
                        ? '127.0.0.1'
                        : window.location.hostname;
                    const isTcp = service.mode === 'tcp' || vp.type === 'tcp';
                    const vpAddr = isTcp ? `${vpHost}:${vp.port}` : `${window.location.protocol}//${vpHost}:${vp.port}`;
                    return (
                        <div
                            key={vp.port}
                            className={cn(
                                "rounded p-2 flex items-center justify-between gap-2 border",
                                isTcp
                                    ? "bg-emerald-500/5 border-emerald-500/20"
                                    : "bg-blue-500/5 border-blue-500/20"
                            )}
                        >
                            <div
                                className={cn(
                                    "text-[11px] font-mono truncate select-all flex items-center gap-1.5",
                                    isTcp ? "text-emerald-600 dark:text-emerald-400" : "text-blue-500"
                                )}
                            >
                                <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", vp.active ? "bg-green-500" : "bg-red-500")} />
                                <span>{isTcp ? 'TCP 监听' : '虚拟端口'}: {vpAddr}</span>
                                {vp.error && <span className="text-red-500 text-[10px]">({vp.error})</span>}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                    onClick={() => copyToClipboard(vpAddr, `vp-${vp.port}`)}
                                    className="text-muted-foreground hover:text-foreground"
                                    title={isTcp ? "复制 TCP 监听地址" : "复制虚拟端口地址"}
                                >
                                    {copiedId === `vp-${vp.port}` ? <Check size={13} className="text-green-500" /> : <Copy size={13} />}
                                </button>
                                <button
                                    onClick={() => handleStopVirtualPort(vp.port)}
                                    className="text-muted-foreground hover:text-red-500"
                                    title="停止并解绑端口"
                                >
                                    <Square size={12} fill="currentColor" />
                                </button>
                            </div>
                        </div>
                    );
                })}

                {/* 精确路由模式：展示快捷代理 URL */}
                {service.mode !== 'transparent' && service.mode !== 'tcp' && (
                    <div className="bg-muted/30 rounded p-2 flex items-center justify-between gap-2 border border-border/30">
                        <div className="text-[10px] font-mono text-muted-foreground truncate select-all">
                            <span className="text-orange-500/70 font-semibold mr-1">代理地址:</span>
                            {proxyUrl}
                        </div>
                        <button
                            onClick={() => copyToClipboard(proxyUrl, serviceCallId)}
                            className="text-muted-foreground hover:text-foreground shrink-0"
                            title="复制代理 URL"
                        >
                            {copiedId === serviceCallId ? <Check size={14} className="text-green-500" /> : <Copy size={14} />}
                        </button>
                    </div>
                )}

                {callingServiceId === serviceCallId && (
                    <div className="text-xs text-blue-500 animate-pulse mt-0 flex items-center gap-1">
                        <Activity size={12} /> 正在调用远程服务...
                    </div>
                )}
            </div>
        );
    };

    return (
        <div className="flex flex-col h-full bg-muted/10">
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/50">
                <h2 className="font-semibold flex items-center gap-2">
                    <Globe size={18} className="text-blue-500" />
                    API 透明代理
                </h2>
                <div className="flex gap-2">
                    <button
                        onClick={handleQueryRemote}
                        disabled={querying}
                        className={cn(
                            "p-1.5 hover:bg-muted rounded-md transition-all text-xs flex items-center gap-1 border border-border/50",
                            querying && "animate-pulse text-blue-500"
                        )}
                        title="发现远程服务"
                    >
                        <RefreshCw size={14} className={cn(querying && "animate-spin")} />
                        {querying ? '正在发现...' : '服务发现'}
                    </button>
                </div>
            </div>

            <div className="flex-1 overflow-hidden flex flex-col md:flex-row divide-y md:divide-y-0 md:divide-x divide-border">

                {/* Local Services Section */}
                <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-background">
                    <div className="flex items-center gap-2 mb-3 px-1">
                        <Server size={16} className="text-green-500" />
                        <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider">本地服务 (Local)</h3>
                        <span className="ml-auto text-xs bg-muted px-2 py-0.5 rounded-full mr-2">{localServices.length}</span>

                        <button
                            onClick={() => {
                                setNewService({
                                    id: '',
                                    name: '',
                                    description: '',
                                    endpoint: 'http://localhost:8080/api/example',
                                    mode: 'exact',
                                    method: 'GET',
                                    enabled: true
                                });
                                setEditingServiceId(null);
                                setIsAddModalOpen(true);
                            }}
                            className="ml-auto p-1 hover:bg-muted rounded-full text-muted-foreground hover:text-foreground transition-colors"
                            title="添加本地服务"
                        >
                            <Plus size={16} />
                        </button>
                    </div>

                    <div className="space-y-3">
                        {localServices.length === 0 && (
                            <div className="text-center py-8 text-muted-foreground text-sm bg-card/30 rounded-lg border border-border/50 border-dashed">
                                暂无本地服务配置，点击 '+' 添加。
                            </div>
                        )}
                        {localServices.length > 0 && groupedLocalServices.length <= 1 && (
                            <div className="grid grid-cols-1 gap-3">
                                {localServices.map(renderLocalServiceCard)}
                            </div>
                        )}
                        {groupedLocalServices.length > 1 && groupedLocalServices.map(ipGroup => {
                            const localGroupKey = `local:${ipGroup.host}`;
                            const isCollapsed = !!collapsedGroups[localGroupKey];
                            return (
                                <div key={localGroupKey} className="border border-border/50 rounded-lg bg-card/40 overflow-hidden">
                                    <button
                                        type="button"
                                        onClick={() => toggleGroup(localGroupKey)}
                                        className="w-full px-3 py-2 flex items-center gap-2 bg-muted/40 hover:bg-muted/60 transition-colors text-left"
                                    >
                                        {isCollapsed ? (
                                            <ChevronRight size={14} className="text-muted-foreground shrink-0" />
                                        ) : (
                                            <ChevronDown size={14} className="text-muted-foreground shrink-0" />
                                        )}
                                        <Network size={13} className="text-green-500 shrink-0" />
                                        <span className="text-xs font-mono font-semibold text-foreground">{ipGroup.host}</span>
                                        {localNodeIp && ipGroup.host === localNodeIp && (
                                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20">
                                                本机
                                            </span>
                                        )}
                                        <span className="ml-auto text-[11px] text-muted-foreground bg-background/60 px-2 py-0.5 rounded-full border border-border/40">
                                            {ipGroup.services.length}
                                        </span>
                                    </button>
                                    {!isCollapsed && (
                                        <div className="p-2.5 grid grid-cols-1 gap-2.5">
                                            {ipGroup.services.map(renderLocalServiceCard)}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>

                {/* Remote Services Section */}
                <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-muted/10">
                    <div className="flex items-center gap-2 mb-3 px-1">
                        <Database size={16} className="text-orange-500" />
                        <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wider">远程服务 (Remote)</h3>
                        <span className="ml-auto text-xs bg-muted px-2 py-0.5 rounded-full">{remoteServices.length}</span>
                    </div>

                    <div className="space-y-4">
                        {remoteServices.length === 0 && (
                            <div className="text-center py-8 text-muted-foreground text-sm bg-card/30 rounded-lg border border-border/50 border-dashed">
                                点击上方 "服务发现" 获取远程设备服务列表。
                            </div>
                        )}
                        {groupedRemoteServices.map(group => {
                            const isCollapsed = !!collapsedGroups[group.key];
                            const shouldNestByIp = group.ipGroups.length > 1
                                || (group.ipGroups.length === 1 && group.nodeIp && group.ipGroups[0].host !== group.nodeIp);
                            return (
                                <div key={group.key} className="border border-border/50 rounded-lg bg-card/40 overflow-hidden">
                                    <button
                                        type="button"
                                        onClick={() => toggleGroup(group.key)}
                                        className="w-full px-3 py-2 flex items-center gap-2 bg-muted/40 hover:bg-muted/60 transition-colors text-left"
                                    >
                                        {isCollapsed ? (
                                            <ChevronRight size={14} className="text-muted-foreground shrink-0" />
                                        ) : (
                                            <ChevronDown size={14} className="text-muted-foreground shrink-0" />
                                        )}
                                        <Server size={14} className="text-blue-500 shrink-0" />
                                        <span className="text-xs font-semibold text-foreground">{group.nodeName}</span>
                                        {group.nodeIp && (
                                            <span className="text-[10px] font-mono text-blue-600 dark:text-blue-400 bg-blue-500/10 px-1.5 py-0.5 rounded border border-blue-500/20">
                                                {group.nodeIp}
                                            </span>
                                        )}
                                        {group.nodeId && (
                                            <span className="text-[10px] font-mono text-muted-foreground bg-background/60 px-1.5 py-0.5 rounded border border-border/40">
                                                {group.nodeId}
                                            </span>
                                        )}
                                        <span className="ml-auto text-[11px] text-muted-foreground bg-background/60 px-2 py-0.5 rounded-full border border-border/40">
                                            {group.services.length}
                                        </span>
                                    </button>

                                    {!isCollapsed && (
                                        shouldNestByIp ? (
                                            <div className="p-2.5 space-y-2.5">
                                                {group.ipGroups.map(ipGroup => {
                                                    const ipGroupKey = `remote:${group.key}:${ipGroup.host}`;
                                                    const isIpCollapsed = !!collapsedGroups[ipGroupKey];
                                                    return (
                                                        <div key={ipGroupKey} className="border border-border/40 rounded-md bg-background/40 overflow-hidden">
                                                            <button
                                                                type="button"
                                                                onClick={() => toggleGroup(ipGroupKey)}
                                                                className="w-full px-2.5 py-1.5 flex items-center gap-1.5 bg-muted/25 hover:bg-muted/45 transition-colors text-left"
                                                            >
                                                                {isIpCollapsed ? (
                                                                    <ChevronRight size={13} className="text-muted-foreground shrink-0" />
                                                                ) : (
                                                                    <ChevronDown size={13} className="text-muted-foreground shrink-0" />
                                                                )}
                                                                <Network size={12} className="text-orange-500 shrink-0" />
                                                                <span className="text-[11px] font-mono font-medium text-foreground">{ipGroup.host}</span>
                                                                {group.nodeIp && ipGroup.host === group.nodeIp && (
                                                                    <span className="text-[10px] px-1.5 py-0 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20">
                                                                        节点本机
                                                                    </span>
                                                                )}
                                                                <span className="ml-auto text-[10px] text-muted-foreground bg-background/60 px-1.5 py-0.5 rounded-full border border-border/40">
                                                                    {ipGroup.services.length}
                                                                </span>
                                                            </button>
                                                            {!isIpCollapsed && (
                                                                <div className="p-2 grid grid-cols-1 gap-2">
                                                                    {ipGroup.services.map(renderRemoteServiceCard)}
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        ) : (
                                            <div className="p-2.5 grid grid-cols-1 gap-2.5">
                                                {group.services.map(renderRemoteServiceCard)}
                                            </div>
                                        )
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            {/* Add Service Modal */}
            {isAddModalOpen && (
                <div className="absolute inset-0 bg-background/80 backdrop-blur-sm flex items-center justify-center p-6 z-50 animate-in fade-in duration-200">
                    <div className="bg-card border border-border shadow-xl rounded-xl w-full max-w-sm flex flex-col">
                        <div className="p-4 border-b border-border">
                            <h3 className="font-semibold text-lg">{editingServiceId ? '编辑本地服务' : '添加本地服务'}</h3>
                        </div>
                        <div className="p-4 space-y-4">
                            <div className="space-y-1">
                                <label className="text-xs font-medium text-muted-foreground">服务 ID (唯一标识)</label>
                                <input
                                    className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
                                    value={newService.id}
                                    onChange={e => setNewService({ ...newService, id: e.target.value })}
                                    placeholder="例如: system_stats"
                                />
                            </div>
                            <div className="space-y-1">
                                <label className="text-xs font-medium text-muted-foreground">显示名称</label>
                                <input
                                    className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
                                    value={newService.name}
                                    onChange={e => setNewService({ ...newService, name: e.target.value })}
                                    placeholder="例如: 系统状态监控"
                                />
                            </div>
                            <div className="flex gap-3">
                                <div className="space-y-1 flex-1 min-w-0">
                                    <label className="text-xs font-medium text-muted-foreground">代理模式</label>
                                    <select
                                        className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
                                        value={newService.mode}
                                        onChange={e => setNewService({ ...newService, mode: e.target.value })}
                                    >
                                        <option value="transparent">透明反代 (Transparent Proxy)</option>
                                        <option value="tcp">TCP 隧道 (TCP Tunnel)</option>
                                        <option value="exact">精确路由 (Exact)</option>
                                    </select>
                                </div>
                                {newService.mode === 'exact' && (
                                    <div className="space-y-1 w-28 shrink-0">
                                        <label className="text-xs font-medium text-muted-foreground">请求方法</label>
                                        <select
                                            className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
                                            value={newService.method}
                                            onChange={e => setNewService({ ...newService, method: e.target.value })}
                                        >
                                            <option value="GET">GET</option>
                                            <option value="POST">POST</option>
                                            <option value="PUT">PUT</option>
                                            <option value="DELETE">DELETE</option>
                                            <option value="PATCH">PATCH</option>
                                        </select>
                                    </div>
                                )}
                            </div>
                            <div className="space-y-1">
                                <label className="text-xs font-medium text-muted-foreground">
                                    {newService.mode === 'tcp' ? '目标 TCP 地址 (host:port)' : '本地 API 地址 (Endpoint)'}
                                </label>
                                <input
                                    className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary"
                                    value={newService.endpoint}
                                    onChange={e => setNewService({ ...newService, endpoint: e.target.value })}
                                    placeholder={newService.mode === 'tcp' ? '例如: 127.0.0.1:22 或 62.146.4.53:22' : 'http://localhost:3000/api...'}
                                />
                            </div>
                            <div className="space-y-1">
                                <label className="text-xs font-medium text-muted-foreground">功能描述</label>
                                <textarea
                                    className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary h-16 resize-none"
                                    value={newService.description}
                                    onChange={e => setNewService({ ...newService, description: e.target.value })}
                                    placeholder="简要描述该服务的功能..."
                                />
                            </div>
                        </div>
                        <div className="p-4 border-t border-border flex justify-end gap-2 bg-muted/20">
                            <button
                                onClick={() => setIsAddModalOpen(false)}
                                className="px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
                            >
                                取消
                            </button>
                            <button
                                onClick={handleSaveService}
                                disabled={!newService.id || !newService.endpoint}
                                className="px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
                            >
                                {editingServiceId ? '保存修改' : '注册服务'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Global Result Modal */}
            {callResult && (
                <div className="absolute inset-0 bg-background/80 backdrop-blur-sm flex items-center justify-center p-6 z-50">
                    <div className="bg-card border border-border shadow-xl rounded-xl w-full max-w-md max-h-[80vh] flex flex-col animate-in fade-in zoom-in-95 duration-200">
                        <div className="p-4 border-b border-border flex justify-between items-center bg-muted/20">
                            <h3 className="font-semibold flex items-center gap-2">
                                <Activity size={18} className="text-green-500" />
                                调用结果 (Result)
                            </h3>
                            <button onClick={() => setCallResult(null)} className="text-muted-foreground hover:text-foreground">✕</button>
                        </div>
                        <div className="p-4 overflow-auto font-mono text-xs whitespace-pre-wrap">
                            {JSON.stringify(callResult, null, 2)}
                        </div>
                        <div className="p-3 border-t border-border bg-muted/20 text-center">
                            <button
                                onClick={() => setCallResult(null)}
                                className="px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 transition-colors"
                            >
                                关闭
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Bind Virtual Port Modal */}
            {bindModal && (() => {
                const portNum = Number(bindModal.port);
                const conflict = portNum ? virtualPorts.find(v => Number(v.port) === portNum) : null;
                const errorMsg = conflict
                    ? `端口 ${portNum} 已被服务 [${conflict.serviceId}] 占用，请更换其他端口`
                    : bindModal.error;
                return (
                    <div className="absolute inset-0 bg-background/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
                        <div className="bg-card border border-border shadow-lg rounded-xl w-full max-w-sm animate-in fade-in zoom-in-95 duration-200">
                            <div className="p-4 border-b border-border flex justify-between items-center">
                                <h3 className="font-semibold flex items-center gap-2 text-sm">
                                    <Link2 size={16} className={bindModal.type === 'tcp' ? "text-emerald-500" : "text-blue-500"} />
                                    {bindModal.type === 'tcp' ? '绑定本地 TCP 转发端口' : '绑定本地虚拟端口'}
                                </h3>
                                <button onClick={() => setBindModal(null)} className="text-muted-foreground hover:text-foreground">✕</button>
                            </div>
                            <div className="p-4 space-y-3">
                                <div className="text-xs text-muted-foreground">
                                    目标远程服务: <span className="font-mono text-foreground">{bindModal.serviceId}</span>
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-medium text-muted-foreground">本地监听端口 (1 - 65535)</label>
                                    <input
                                        type="number"
                                        min="1"
                                        max="65535"
                                        className="w-full bg-background border border-input rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary"
                                        value={bindModal.port}
                                        onChange={e => setBindModal({ ...bindModal, port: e.target.value, error: '' })}
                                        placeholder={bindModal.type === 'tcp' ? '例如: 2222' : '例如: 18080'}
                                    />
                                </div>
                                {errorMsg && (
                                    <div className="text-xs text-red-500 bg-red-500/10 border border-red-500/20 rounded px-2.5 py-1.5">
                                        {errorMsg}
                                    </div>
                                )}
                            </div>
                            <div className="p-3 border-t border-border flex justify-end gap-2 bg-muted/20">
                                <button
                                    onClick={() => setBindModal(null)}
                                    className="px-3 py-1.5 text-sm hover:bg-muted rounded-md transition-colors"
                                >
                                    取消
                                </button>
                                <button
                                    onClick={handleStartVirtualPort}
                                    disabled={!!conflict || !bindModal.port}
                                    className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors disabled:opacity-50"
                                >
                                    启动映射
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}
        </div>
    );
}
