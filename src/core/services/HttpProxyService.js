/**
 * HttpProxyService.js
 * API Forwarding & Transparent Proxy Service
 * Protocol v2.3 (0x30-0x34)
 */

const EventEmitter = require('events');
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const config = require('config');
const { logger } = require('../../utils/logger');
const { getLocalLanIp } = require('../../utils/osUtils');

// Packet Types
const PT = {
    CALL: 0x30,
    RESULT: 0x31,
    QUERY: 0x32,
    LIST: 0x33,
    CHUNK: 0x34
};

// HTTP Hop-by-Hop headers that must not be forwarded across proxies
const HOP_BY_HOP_HEADERS = new Set([
    'host',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    'proxy-connection',
    'content-length'
]);

const COMPRESS_THRESHOLD_BYTES = 512;

class HttpProxyService extends EventEmitter {
    constructor() {
        super();
        this.serviceId = 'http-proxy';
        this.logger = logger.create('HttpProxy');

        // Service Registry
        this.localServices = new Map();
        this.remoteServices = new Map();

        // Virtual Ports (Transparent Reverse Proxy listeners): Map<port, Object>
        this.virtualPorts = new Map();

        // Pending Requests
        this.pendingRequests = new Map();

        // Scheduler, RouteEngine & TunnelService
        this.scheduler = null;
        this.routeEngine = null;
        this.tunnelService = null;

        // Node Identity
        this.identity = { nodeName: '', network: '', nodeId: '' };

        // Config Path for persistence
        this.configPath = path.join(process.cwd(), 'config', 'default.json');

        // Auto Discovery
        this.discoveryTimer = null;
        const autoRegister = config.has('services.autoRegister') ? config.get('services.autoRegister') : false;
        if (autoRegister) {
            this.setAutoDiscovery(true);
        }

        // Start Health Check Loop
        this.healthCheckTimer = setInterval(() => this._checkLocalServices(), 30000); // Check every 30s
    }

    setScheduler(scheduler) {
        this.scheduler = scheduler;
    }

    setRouteEngine(routeEngine) {
        this.routeEngine = routeEngine;
    }

    setIdentity(identity) {
        if (!identity) return;
        if (identity.nodeName) this.identity.nodeName = identity.nodeName;
        if (identity.network !== undefined) this.identity.network = identity.network;
        if (identity.nodeId) this.identity.nodeId = identity.nodeId;
    }

    setAutoDiscovery(enabled) {
        if (this.discoveryTimer) {
            clearInterval(this.discoveryTimer);
            this.discoveryTimer = null;
        }

        if (enabled) {
            this.logger.info('Auto-discovery enabled: broadcasting every 60s');
            // Initial broadcast
            setTimeout(() => this.queryRemoteServices().catch(() => { }), 1000);

            // Periodical broadcast
            this.discoveryTimer = setInterval(() => {
                this.queryRemoteServices().catch(err => {
                    // Ignore timeouts in auto-discovery as it's fire-and-forget for discovery
                });
            }, 60000); // 60s interval
        } else {
            this.logger.info('Auto-discovery disabled');
        }
    }

    getInterestedTypes() {
        return Object.values(PT);
    }

    /**
     * Handle incoming frames
     */
    handleFrame(frame) {
        try {
            switch (frame.type) {
                case PT.CALL:
                    this.handleServiceCall(frame);
                    break;
                case PT.RESULT:
                    this.handleServiceResult(frame);
                    break;
                case PT.QUERY:
                    this.handleServiceQuery(frame);
                    break;
                case PT.LIST:
                    this.handleServiceList(frame);
                    break;
                case PT.CHUNK:
                    this.handleServiceChunk(frame);
                    break;
            }
        } catch (err) {
            this.logger.error(`Error handling frame type ${frame.type}`, err);
        }
    }

    // =========================================================================
    // Service Management & Persistence
    // =========================================================================

    /**
     * Load services from config module
     */
    loadServicesFromConfig(cfg, loadVirtualPorts = true) {
        const services = cfg.has('services.localServices') ? cfg.get('services.localServices') : {};

        for (const [id, svcConfig] of Object.entries(services)) {
            if (svcConfig.enabled !== false) {
                this.registerService(id, svcConfig, false); // false = no persist during load
            }
        }
        this.logger.info(`Loaded ${this.localServices.size} local services`);

        if (loadVirtualPorts) {
            this.loadVirtualPortsFromConfig(cfg);
        }
    }

    setTunnelService(tunnelService) {
        this.tunnelService = tunnelService;
    }

    /**
     * 解析 TCP 服务地址（兼容 tcp://host:port、host:port、[ipv6]:port、:port）
     */
    _parseTcpEndpoint(endpoint) {
        if (typeof endpoint !== 'string') return null;
        const raw = endpoint.trim().replace(/^tcp:\/\//i, '');
        if (!raw) return null;

        let host = '127.0.0.1';
        let portStr = '';

        if (raw.startsWith('[')) {
            const closeIdx = raw.indexOf(']');
            if (closeIdx === -1) return null;
            host = raw.slice(1, closeIdx);
            if (raw[closeIdx + 1] !== ':') return null;
            portStr = raw.slice(closeIdx + 2);
        } else {
            const colonIdx = raw.lastIndexOf(':');
            if (colonIdx === -1) return null;
            host = raw.slice(0, colonIdx).trim() || '127.0.0.1';
            portStr = raw.slice(colonIdx + 1).trim();
        }

        const port = parseInt(portStr, 10);
        if (!port || port < 1 || port > 65535 || String(port) !== portStr) return null;
        return { host, port };
    }

    /**
     * 解析服务目标主机/IP（回环地址与 0.0.0.0 自动归一为本机局域网 IP）
     */
    _resolveServiceTargetHost(service, nodeIp = getLocalLanIp()) {
        if (!service || typeof service.endpoint !== 'string') return nodeIp || '127.0.0.1';
        let host = '';
        if (service.mode === 'tcp') {
            host = (this._parseTcpEndpoint(service.endpoint) || {}).host || '';
        } else {
            const raw = service.endpoint.trim();
            if (raw) {
                try {
                    const urlStr = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
                    host = new URL(urlStr).hostname || '';
                } catch {
                    host = '';
                }
            }
        }
        host = String(host || '').trim().replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
        if (!host || host.toLowerCase() === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') {
            return nodeIp || '127.0.0.1';
        }
        return host;
    }

    /**
     * 供 TunnelService 调用：仅返回本机已发布且启用的 TCP 服务目标
     */
    getTcpServiceTarget(serviceId) {
        const svc = this.localServices.get(serviceId);
        if (!svc || svc.mode !== 'tcp' || svc.enabled === false) return null;
        return this._parseTcpEndpoint(svc.endpoint);
    }

    /**
     * Register a local service
     * @param {string} id 
     * @param {Object} config 
     * @param {boolean} persist - Whether to save to disk
     */
    registerService(id, config, persist = true) {
        this.localServices.set(id, {
            id,
            name: config.name || id,
            description: config.description || '',
            version: config.version || '1.0',
            endpoint: config.endpoint,
            mode: config.mode || 'exact',
            method: config.method || 'GET',
            timeout: config.timeout || 10000,
            headers: config.headers || {},
            params: config.params || {},
            enabled: config.enabled !== false,
            status: 'unknown',
            lastCheck: 0
        });

        if (persist) {
            this._persistConfig();
            this.broadcastLocalServices();
        }

        // Trigger immediate check
        this._checkServiceHealth(this.localServices.get(id));
    }

    /**
     * Persist current services to config/default.json
     */
    async _persistConfig() {
        try {
            let currentConfig = {};
            if (fs.existsSync(this.configPath)) {
                currentConfig = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
            }

            if (!currentConfig.services) currentConfig.services = {};
            if (!currentConfig.services.localServices) currentConfig.services.localServices = {};

            // Update localServices from memory
            for (const [id, svc] of this.localServices) {
                const entry = {
                    name: svc.name,
                    description: svc.description,
                    version: svc.version,
                    endpoint: svc.endpoint,
                    method: svc.method,
                    timeout: svc.timeout,
                    enabled: svc.enabled,
                    headers: svc.headers,
                    params: svc.params
                };
                if (svc.mode === 'transparent' || svc.mode === 'tcp') {
                    entry.mode = svc.mode;
                }
                currentConfig.services.localServices[id] = entry;
            }

            fs.writeFileSync(this.configPath, JSON.stringify(currentConfig, null, 2), 'utf8');
            this.logger.info('Config persisted to disk');
        } catch (err) {
            this.logger.error('Failed to persist config', err);
        }
    }

    /**
     * Unregister a local service
     * @param {string} id 
     * @param {boolean} persist
     */
    unregisterService(id, persist = true) {
        if (this.localServices.has(id)) {
            this.localServices.delete(id);

            if (persist) {
                try {
                    let currentConfig = {};
                    if (fs.existsSync(this.configPath)) {
                        currentConfig = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
                    }

                    if (currentConfig.services && currentConfig.services.localServices) {
                        delete currentConfig.services.localServices[id];
                        fs.writeFileSync(this.configPath, JSON.stringify(currentConfig, null, 2), 'utf8');
                        this.logger.info(`Service ${id} data removed from config`);
                    }
                } catch (e) {
                    this.logger.error('Failed to update config for removal:', e);
                }
                this.broadcastLocalServices();
            }
        }
    }

    // =========================================================================
    // Client Side: Invoke Remote or Local Service
    // =========================================================================

    /**
     * Resolve target network destination & actual service ID
     */
    _resolveTarget(serviceId) {
        let targetDst = null;
        let actualServiceId = serviceId;

        if (serviceId.includes('/')) {
            const parts = serviceId.split('/');
            if (parts.length >= 3) {
                // 格式: [network]/[nodeName]/[serviceId]
                targetDst = `${parts[0]}/${parts[1]}`;
                actualServiceId = parts.slice(2).join('/');
            } else if (parts.length === 2) {
                // 格式: [network]/[serviceId] 或 [nodeName]/[serviceId]
                const remote = this.remoteServices.get(serviceId);
                if (remote && remote.targetNode) {
                    targetDst = remote.targetNode;
                } else {
                    targetDst = `${parts[0]}/*`;
                }
                actualServiceId = parts[1];
            }
        } else if (this.remoteServices.has(serviceId)) {
            const remote = this.remoteServices.get(serviceId);
            if (remote && remote.targetNode) {
                targetDst = remote.targetNode;
            } else if (remote && remote.network) {
                targetDst = `${remote.network}/*`;
            } else {
                targetDst = '*';
            }
            actualServiceId = remote.id || serviceId;
        }

        return { targetDst, actualServiceId };
    }

    /**
     * Dispatch a PT.CALL request to remote node and await response
     */
    _dispatchCallRequest(serviceId, targetDst, request, timeout = 30000) {
        const requestId = request.id;
        const payload = Buffer.from(JSON.stringify(request));

        if (this.routeEngine) {
            this.routeEngine.send({
                type: PT.CALL,
                dst: targetDst,
                payload,
                priority: 1
            });
            this.logger.info(`[PULL] Requesting ${serviceId} -> dst=${targetDst} (${requestId})`);
        } else if (this.scheduler) {
            this.scheduler.enqueue(PT.CALL, 0, payload, 1);
            this.logger.info(`[PULL] Requesting ${serviceId} via Serial (${requestId})`);
        } else {
            throw new Error('No transport available to call service');
        }

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRequests.delete(requestId);
                reject(new Error(`Service call timeout: ${serviceId}`));
            }, timeout);

            this.pendingRequests.set(requestId, {
                resolve,
                reject,
                timer,
                chunks: [],
                totalChunks: 0
            });
        });
    }

    _filterHeaders(headers = {}) {
        const out = {};
        for (const [k, v] of Object.entries(headers)) {
            const lower = k.toLowerCase();
            if (!HOP_BY_HOP_HEADERS.has(lower) && v !== undefined) {
                out[lower] = v;
            }
        }
        return out;
    }

    _isCompressibleContentType(contentType = '') {
        const ct = String(contentType).toLowerCase();
        return ct.includes('text/') ||
            ct.includes('application/json') ||
            ct.includes('application/javascript') ||
            ct.includes('application/xml') ||
            ct.includes('application/x-www-form-urlencoded') ||
            ct.includes('image/svg+xml') ||
            ct.includes('+json') ||
            ct.includes('+xml');
    }

    _compressIfBeneficial(buf, headers = {}) {
        if (!Buffer.isBuffer(buf) || buf.length <= COMPRESS_THRESHOLD_BYTES) {
            return { buffer: buf || Buffer.alloc(0), compressed: false };
        }
        // Skip if already encoded (e.g. gzip/br/deflate)
        const encoding = headers['content-encoding'] || headers['Content-Encoding'];
        if (encoding) {
            return { buffer: buf, compressed: false };
        }
        const ct = headers['content-type'] || headers['Content-Type'] || '';
        if (ct && !this._isCompressibleContentType(ct)) {
            return { buffer: buf, compressed: false };
        }
        try {
            const gz = zlib.gzipSync(buf);
            if (gz.length < buf.length * 0.9) {
                return { buffer: gz, compressed: true };
            }
        } catch (e) {
            // fallback to uncompressed
        }
        return { buffer: buf, compressed: false };
    }

    _decompressIfNeeded(base64Str, compressed) {
        if (!base64Str) return Buffer.alloc(0);
        const raw = Buffer.from(base64Str, 'base64');
        if (!compressed) return raw;
        return zlib.gunzipSync(raw);
    }

    /**
     * Call a service (Local direct execution or remote multi-network routing)
     */
    async pullService(serviceId, params = {}, timeout = 30000) {
        const { targetDst, actualServiceId } = this._resolveTarget(serviceId);

        if (targetDst) {
            const requestId = this._generateRequestId();
            const request = {
                id: requestId,
                service: actualServiceId,
                caller: this.routeEngine ? this.routeEngine.localAddress : '',
                params
            };
            return await this._dispatchCallRequest(serviceId, targetDst, request, timeout);
        }

        if (this.localServices.has(serviceId)) {
            return await this._callLocalService(serviceId, params);
        }

        throw new Error(`Service not found: ${serviceId}`);
    }

    /**
     * Transparent HTTP/1.1 Reverse Proxy Call (Binary-Safe, Raw Forwarding)
     * @param {string} serviceId
     * @param {Object} reqInfo - { method, rawUrl, headers, bodyBuffer }
     * @param {number} timeout
     * @returns {Promise<{ statusCode: number, headers: Object, body: Buffer }>}
     */
    async pullTransparent(serviceId, reqInfo, timeout = 30000) {
        const { targetDst, actualServiceId } = this._resolveTarget(serviceId);

        if (targetDst) {
            const requestId = this._generateRequestId();
            const filteredHeaders = this._filterHeaders(reqInfo.headers);
            const rawBody = Buffer.isBuffer(reqInfo.bodyBuffer) ? reqInfo.bodyBuffer : Buffer.alloc(0);
            const { buffer: outBuf, compressed } = this._compressIfBeneficial(rawBody, filteredHeaders);

            const request = {
                id: requestId,
                mode: 'transparent',
                service: actualServiceId,
                caller: this.routeEngine ? this.routeEngine.localAddress : '',
                method: reqInfo.method || 'GET',
                rawUrl: reqInfo.rawUrl || '/',
                headers: filteredHeaders,
                body: outBuf.length > 0 ? outBuf.toString('base64') : null,
                compressed
            };

            const rawResult = await this._dispatchCallRequest(serviceId, targetDst, request, timeout);
            const envelope = typeof rawResult === 'string' ? JSON.parse(rawResult) : rawResult;
            return {
                statusCode: envelope.statusCode || 200,
                headers: envelope.headers || {},
                body: this._decompressIfNeeded(envelope.body, envelope.compressed)
            };
        }

        if (this.localServices.has(serviceId)) {
            return await this._callLocalTransparent(serviceId, reqInfo);
        }

        throw new Error(`Service not found: ${serviceId}`);
    }

    async _callLocalTransparent(serviceId, reqInfo) {
        const svc = this.localServices.get(serviceId);
        if (!svc) throw new Error(`Local service not found: ${serviceId}`);
        if (!svc.enabled) throw new Error(`Local service disabled: ${serviceId}`);

        const mergedHeaders = {
            ...this._filterHeaders(svc.headers),
            ...this._filterHeaders(reqInfo.headers)
        };
        const res = await this.callLocalHttpRaw(svc.endpoint, {
            method: reqInfo.method || 'GET',
            rawUrl: reqInfo.rawUrl || '/',
            headers: mergedHeaders,
            body: reqInfo.bodyBuffer,
            timeout: svc.timeout
        });
        return {
            statusCode: res.statusCode,
            headers: this._filterHeaders(res.headers),
            body: res.bodyBuffer
        };
    }

    /**
     * 直接在本地执行本地注册的 API 服务
     */
    async _callLocalService(serviceId, params = {}) {
        if (!this.localServices.has(serviceId)) {
            throw new Error(`Local service not found: ${serviceId}`);
        }
        const svc = this.localServices.get(serviceId);
        if (!svc.enabled) {
            throw new Error(`Local service disabled: ${serviceId}`);
        }

        let endpoint = svc.endpoint;
        let method = svc.method;
        let targetHeaders = { ...svc.headers };
        let reqBody = null;

        if (params.__gateway) {
            if (svc.mode === 'gateway') {
                const gatewayMeta = params.__gateway;
                method = gatewayMeta.method || 'GET';
                if (gatewayMeta.path) {
                    const baseUrl = endpoint.replace(/\/+$/, '');
                    const subPath = gatewayMeta.path.startsWith('/') ? gatewayMeta.path : `/${gatewayMeta.path}`;
                    endpoint = `${baseUrl}${subPath}`;
                }
            }
            delete params.__gateway;
        }

        if (params.__headers) {
            const inboundHeaders = params.__headers;
            const skipHeaders = ['host', 'connection', 'content-length'];
            for (const [k, v] of Object.entries(inboundHeaders)) {
                if (!skipHeaders.includes(k.toLowerCase())) {
                    targetHeaders[k] = v;
                }
            }
            delete params.__headers;
        }

        if (params.__body !== undefined) {
            reqBody = params.__body;
            delete params.__body;
        }

        const callParams = reqBody !== null ? reqBody : params;
        return await this.callLocalHttp(endpoint, callParams, {
            method,
            headers: targetHeaders,
            timeout: svc.timeout
        });
    }

    /**
     * Handle header packet (0x31) or small response
     */
    handleServiceResult(frame) {
        let response;
        try {
            response = JSON.parse(frame.body.toString());
        } catch (err) {
            this.logger.error('Invalid JSON in SERVICE_RESULT');
            return;
        }

        const { id, status, data, error, chunked, total } = response;
        const pending = this.pendingRequests.get(id);

        if (!pending) return; // Cleanup timed out request

        if (error) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(id);
            pending.reject(new Error(error));
            return;
        }

        if (chunked) {
            // Prepare for chunks
            pending.totalChunks = total;
            pending.chunks = new Array(total);
            this.logger.info(`[CHUNK] Expecting ${total} chunks for ${id}`);
        } else {
            // Direct success
            clearTimeout(pending.timer);
            this.pendingRequests.delete(id);
            pending.resolve(data);
        }
    }

    /**
     * Handle chunk (0x34)
     */
    handleServiceChunk(frame) {
        let chunk;
        try {
            chunk = JSON.parse(frame.body.toString());
        } catch (err) { return; }

        const { id, seq, total, data } = chunk;
        const pending = this.pendingRequests.get(id);

        if (!pending) return;

        pending.chunks[seq] = data;

        // Check if complete
        let receivedCount = 0;
        let totalSize = 0;
        for (let i = 0; i < total; i++) {
            if (pending.chunks[i]) {
                receivedCount++;
                totalSize += pending.chunks[i].length;
            }
        }

        if (receivedCount === total) {
            this.logger.info(`[CHUNK] Reassembled ${id}, size: ${totalSize}`);
            clearTimeout(pending.timer);
            this.pendingRequests.delete(id);

            // Reassemble
            const fullData = pending.chunks.join('');
            pending.resolve(fullData);
        }
    }


    // =========================================================================
    // Server Side: Handle Incoming Call
    // =========================================================================

    async handleServiceCall(frame) {
        let request;
        try {
            request = JSON.parse(frame.body.toString());
        } catch (e) { return; }

        const { id, service, params, caller, mode } = request;
        const targetCaller = caller || (frame.route ? frame.route.src : '*');

        // 1. Strict Whitelist Check
        if (!this.localServices.has(service)) {
            return this._sendResult(id, 500, null, `Service not found: ${service}`, targetCaller);
        }

        const svc = this.localServices.get(service);
        if (!svc.enabled) {
            return this._sendResult(id, 500, null, `Service disabled: ${service}`, targetCaller);
        }

        // 1.5 Transparent Reverse Proxy Mode (Binary-Safe, Raw Forwarding)
        if (mode === 'transparent') {
            try {
                const reqBody = this._decompressIfNeeded(request.body, request.compressed);
                const mergedHeaders = {
                    ...this._filterHeaders(svc.headers),
                    ...this._filterHeaders(request.headers)
                };

                const res = await this.callLocalHttpRaw(svc.endpoint, {
                    method: request.method || 'GET',
                    rawUrl: request.rawUrl || '/',
                    headers: mergedHeaders,
                    body: reqBody,
                    timeout: svc.timeout
                });

                const resHeaders = this._filterHeaders(res.headers);
                const { buffer: outBuf, compressed } = this._compressIfBeneficial(res.bodyBuffer, resHeaders);
                const envelope = JSON.stringify({
                    __transparent: true,
                    statusCode: res.statusCode,
                    headers: resHeaders,
                    body: outBuf.length > 0 ? outBuf.toString('base64') : '',
                    compressed
                });

                this._sendResult(id, res.statusCode, envelope, null, targetCaller);
            } catch (err) {
                this._sendResult(id, 502, null, err.message, targetCaller);
            }
            return;
        }

        // 2. Exact Mode
        const endpoint = svc.endpoint;
        const method = svc.method;
        const targetHeaders = { ...svc.headers };
        let reqBody = null;

        if (params && params.__headers) {
            const inboundHeaders = params.__headers;
            const skipHeaders = ['host', 'connection', 'content-length'];
            for (const [k, v] of Object.entries(inboundHeaders)) {
                if (!skipHeaders.includes(k.toLowerCase())) {
                    targetHeaders[k] = v;
                }
            }
            delete params.__headers;
        }

        if (params && params.__body !== undefined) {
            reqBody = params.__body;
            delete params.__body;
        }

        try {
            const callParams = reqBody !== null ? reqBody : (params || {});

            const result = await this.callLocalHttp(endpoint, callParams, {
                method: method,
                headers: targetHeaders,
                timeout: svc.timeout
            });

            this._sendResult(id, 200, result, null, targetCaller);

        } catch (err) {
            this._sendResult(id, 500, null, err.message, targetCaller);
        }
    }

    async callLocalHttp(endpoint, params, options) {
        const url = require('url');
        const parsedUrl = url.parse(endpoint);
        const method = options.method || 'GET';

        return new Promise((resolve, reject) => {
            let path = parsedUrl.path;
            let postData = null;

            if (method === 'GET') {
                const qs = new URLSearchParams(params).toString();
                if (qs) path += '?' + qs;
            } else {
                postData = JSON.stringify(params);
            }

            const httpMod = parsedUrl.protocol === 'https:' ? https : http;
            const req = httpMod.request({
                hostname: parsedUrl.hostname,
                port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
                path,
                method,
                headers: {
                    'Content-Type': 'application/json',
                    ...options.headers
                },
                timeout: options.timeout
            }, res => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
                    else reject(new Error(`HTTP ${res.statusCode}`));
                });
            });

            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });

            if (postData) req.write(postData);
            req.end();
        });
    }

    /**
     * Binary-Safe Raw HTTP/1.1 Request Forwarder
     * Preserves method, rawUrl (pathname + query), headers, statusCode, and Buffer body
     */
    async callLocalHttpRaw(baseEndpoint, options = {}) {
        const parsedBase = new URL(baseEndpoint);
        const method = (options.method || 'GET').toUpperCase();
        const rawUrl = options.rawUrl || '/';
        const basePath = parsedBase.pathname === '/' ? '' : parsedBase.pathname.replace(/\/+$/, '');
        const reqPath = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
        const finalPath = `${basePath}${reqPath}` || '/';

        const reqHeaders = { ...options.headers };
        const bodyBuf = Buffer.isBuffer(options.body) ? options.body : Buffer.alloc(0);
        if (bodyBuf.length > 0) {
            reqHeaders['content-length'] = bodyBuf.length;
        }

        return new Promise((resolve, reject) => {
            const httpMod = parsedBase.protocol === 'https:' ? https : http;
            const req = httpMod.request({
                hostname: parsedBase.hostname,
                port: parsedBase.port || (parsedBase.protocol === 'https:' ? 443 : 80),
                path: finalPath,
                method,
                headers: reqHeaders,
                timeout: options.timeout || 30000
            }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        statusCode: res.statusCode || 200,
                        headers: res.headers || {},
                        bodyBuffer: Buffer.concat(chunks)
                    });
                });
            });

            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Upstream HTTP request timeout'));
            });

            if (bodyBuf.length > 0) {
                req.write(bodyBuf);
            }
            req.end();
        });
    }

    _sendResult(requestId, status, data, error, caller = null) {
        // threshold 4KB
        const CHUNK_SIZE = 4096;

        if (this.routeEngine && caller) {
            if (error || !data || data.length <= CHUNK_SIZE) {
                const payload = Buffer.from(JSON.stringify({ id: requestId, status, data, error }));
                this.routeEngine.send({
                    type: PT.RESULT,
                    dst: caller,
                    payload,
                    priority: 1
                });
            } else {
                const totalChunks = Math.ceil(data.length / CHUNK_SIZE);
                const header = Buffer.from(JSON.stringify({
                    id: requestId,
                    status,
                    chunked: true,
                    total: totalChunks
                }));
                this.routeEngine.send({
                    type: PT.RESULT,
                    dst: caller,
                    payload: header,
                    priority: 1
                });

                for (let i = 0; i < totalChunks; i++) {
                    const chunkData = data.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
                    const chunkPacket = Buffer.from(JSON.stringify({
                        id: requestId,
                        seq: i,
                        total: totalChunks,
                        data: chunkData
                    }));
                    this.routeEngine.send({
                        type: PT.CHUNK,
                        dst: caller,
                        payload: chunkPacket,
                        priority: 2
                    });
                }
            }
            return;
        }

        // 回退至调度器发送
        if (this.scheduler) {
            if (error || !data || data.length <= CHUNK_SIZE) {
                const payload = JSON.stringify({ id: requestId, status, data, error });
                this.scheduler.enqueue(PT.RESULT, 0, Buffer.from(payload), 1);
            } else {
                const totalChunks = Math.ceil(data.length / CHUNK_SIZE);
                const header = JSON.stringify({
                    id: requestId,
                    status,
                    chunked: true,
                    total: totalChunks
                });
                this.scheduler.enqueue(PT.RESULT, 0, Buffer.from(header), 1);

                for (let i = 0; i < totalChunks; i++) {
                    const chunkData = data.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
                    const chunkPacket = JSON.stringify({
                        id: requestId,
                        seq: i,
                        total: totalChunks,
                        data: chunkData
                    });
                    this.scheduler.enqueue(PT.CHUNK, 0, Buffer.from(chunkPacket), 2);
                }
            }
        }
    }

    // =========================================================================
    // Service Discovery
    // =========================================================================

    async queryRemoteServices(filter = {}) {
        // Also trigger local health check immediately
        this._checkLocalServices();

        const id = this._generateRequestId();
        const network = (this.identity && this.identity.network) || '';
        const nodeId = (this.identity && this.identity.nodeId) || '';
        const caller = nodeId
            ? `${network || 'default'}/${nodeId}`
            : (this.routeEngine ? this.routeEngine.localAddress : '');
        const payload = JSON.stringify({ id, filter, caller, network, nodeId });

        try {
            if (this.routeEngine) {
                this.routeEngine.send({
                    type: PT.QUERY,
                    dst: '*',
                    payload: Buffer.from(payload),
                    priority: 1
                });
            } else if (this.scheduler) {
                this.scheduler.enqueue(PT.QUERY, 0, Buffer.from(payload), 1);
            }

            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pendingRequests.delete(id);
                    reject(new Error('Query timeout'));
                }, 10000); // 10s timeout for query

                this.pendingRequests.set(id, { resolve, reject, timer });
            });
        } catch (err) {
            this.logger.warn('Failed to send service query');
            return Promise.resolve([]); // Return empty list gracefully
        }
    }

    handleServiceQuery(frame) {
        let query;
        try { query = JSON.parse(frame.body.toString()); } catch (e) { return; }

        const { id, filter, caller, network: callerNet, nodeId: callerNodeId } = query;
        const targetCaller = callerNodeId
            ? `${callerNet || 'default'}/${callerNodeId}`
            : (caller || (frame.route ? frame.route.src : '*'));
        const network = (this.identity && this.identity.network) || '';
        const nodeName = (this.identity && this.identity.nodeName) || '';
        const nodeId = (this.identity && this.identity.nodeId) || '';
        const nodeIp = getLocalLanIp();

        let services = Array.from(this.localServices.values()).map(s => {
            const globalId = (network && nodeName)
                ? `${network}/${nodeName}/${s.id}`
                : (network ? `${network}/${s.id}` : s.id);

            return {
                id: s.id,
                globalId,
                name: s.name,
                description: s.description,
                version: s.version,
                mode: s.mode,          // 对端需要知道是否为网关模式
                method: s.method,
                enabled: s.enabled,
                params: s.params,
                status: s.status,
                network,
                nodeName,
                nodeId,
                nodeIp,
                targetHost: this._resolveServiceTargetHost(s, nodeIp)
            };
        });

        if (filter && filter.enabled) {
            services = services.filter(s => s.enabled);
        }

        const resp = JSON.stringify({ id, services, network, nodeName, nodeId, nodeIp });

        if (this.routeEngine && targetCaller) {
            this.routeEngine.send({
                type: PT.LIST,
                dst: targetCaller,
                payload: Buffer.from(resp),
                priority: 1
            });
        } else if (this.scheduler) {
            this.scheduler.enqueue(PT.LIST, 0, Buffer.from(resp), 1);
        }
    }

    handleServiceList(frame) {
        let resp;
        try { resp = JSON.parse(frame.body.toString()); } catch (e) { return; }

        const { id, services, network, nodeName, nodeId, nodeIp } = resp;
        const pending = this.pendingRequests.get(id);

        const net = network || (frame.route && frame.route.src && frame.route.src.includes('/') ? frame.route.src.split('/')[0] : '');
        const node = nodeName || (frame.route && frame.route.src && frame.route.src.includes('/') ? frame.route.src.split('/')[1] : (frame.route ? frame.route.src : ''));
        const senderTargetNode = (net && node) ? `${net}/${node}` : (frame.route ? frame.route.src : (node || null));

        if (Array.isArray(services)) {
            const belongsToSender = (entry) => {
                // 1. 物理真 ID 最高优先级匹配
                if (nodeId && entry.nodeId) {
                    return entry.nodeId === nodeId;
                }
                if (senderTargetNode && entry.targetNode) {
                    return entry.targetNode === senderTargetNode;
                }
                if (node && entry.nodeName) {
                    return entry.nodeName === node && (net ? entry.network === net : true);
                }
                if (frame.route && frame.route.src && entry.targetNode) {
                    return entry.targetNode === frame.route.src;
                }
                if (!senderTargetNode && !entry.targetNode && !nodeId && !entry.nodeId) {
                    return true;
                }
                return false;
            };

            const incomingEntries = [];
            const newGlobalIds = new Set();

            services.forEach(s => {
                const sNet = s.network || net || '';
                const sNode = s.nodeName || node || '';
                const sNodeId = s.nodeId || nodeId || '';
                const globalId = s.globalId || ((sNet && sNode) ? `${sNet}/${sNode}/${s.id}` : (sNet ? `${sNet}/${s.id}` : s.id));
                const targetNode = (sNet && sNode) ? `${sNet}/${sNode}` : (senderTargetNode || null);

                const entry = {
                    ...s,
                    globalId,
                    network: sNet,
                    nodeName: sNode,
                    nodeId: sNodeId,
                    nodeIp: s.nodeIp || nodeIp || '',
                    targetHost: s.targetHost || s.nodeIp || nodeIp || '',
                    targetNode
                };
                incomingEntries.push(entry);
                newGlobalIds.add(globalId);
            });

            // 1. 淘汰属于该节点但不在最新列表中的历史远程服务
            const staleKeys = [];
            for (const [key, entry] of this.remoteServices) {
                if (belongsToSender(entry)) {
                    if (!newGlobalIds.has(entry.globalId)) {
                        staleKeys.push(key);
                    }
                }
            }
            for (const key of staleKeys) {
                this.remoteServices.delete(key);
            }

            // 2. 写入/更新当前接收到的服务（支持全限定名及多级别名）
            for (const entry of incomingEntries) {
                // 全局三段式主键: network/nodeName/serviceId
                this.remoteServices.set(entry.globalId, entry);

                // 两段式别名: network/serviceId
                if (entry.network && entry.globalId !== `${entry.network}/${entry.id}`) {
                    const netAlias = `${entry.network}/${entry.id}`;
                    if (!this.remoteServices.has(netAlias) || belongsToSender(this.remoteServices.get(netAlias))) {
                        this.remoteServices.set(netAlias, entry);
                    }
                }

                // 一段式短别名: serviceId
                if (!this.remoteServices.has(entry.id)) {
                    this.remoteServices.set(entry.id, entry);
                } else {
                    const existing = this.remoteServices.get(entry.id);
                    if (belongsToSender(existing)) {
                        this.remoteServices.set(entry.id, entry);
                    }
                }
            }

            // 3. 抛出远程服务更新事件
            this.emit('remote_services_updated', this.getRemoteServices());
        }

        if (pending) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(id);
            pending.resolve(this.getRemoteServices());
        }
    }

    // =========================================================================
    // Util
    // =========================================================================

    _generateRequestId() {
        return `req_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
    }

    getLocalServicesMeta() {
        const nodeIp = getLocalLanIp();
        return Array.from(this.localServices.values()).map(s => ({
            id: s.id,
            name: s.name,
            description: s.description,
            endpoint: s.endpoint,
            mode: s.mode,          // 暴露 mode 给前端
            method: s.method,
            enabled: s.enabled,
            status: s.status,
            nodeIp,
            targetHost: this._resolveServiceTargetHost(s, nodeIp)
        }));
    }

    getRemoteServices() {
        const seen = new Set();
        const result = [];
        for (const [key, s] of this.remoteServices) {
            const uniqueKey = s.globalId || s.id;
            if (!seen.has(uniqueKey)) {
                seen.add(uniqueKey);
                result.push(s);
            }
        }
        return result;
    }

    clearRemoteServices() {
        this.remoteServices.clear();
        this.emit('remote_services_updated', []);
    }

    // =========================================================================
    // Health Check
    // =========================================================================

    _checkLocalServices() {
        for (const service of this.localServices.values()) {
            this._checkServiceHealth(service);
        }
    }

    async _checkServiceHealth(service) {
        if (!service.enabled) {
            service.status = 'unknown'; // Disabled services are not checked
            return;
        }

        // TCP 服务采用原生 TCP 握手探活，避免向 SSH 等端口发送 HTTP 请求
        if (service.mode === 'tcp') {
            const target = this._parseTcpEndpoint(service.endpoint);
            if (!target) {
                service.status = 'offline';
                service.lastCheck = Date.now();
                return;
            }
            const socket = net.createConnection({ host: target.host, port: target.port });
            let settled = false;
            const finish = (status) => {
                if (settled) return;
                settled = true;
                service.status = status;
                service.lastCheck = Date.now();
                try { socket.destroy(); } catch (e) { /* ignore */ }
            };
            socket.setTimeout(2500);
            socket.on('connect', () => finish('online'));
            socket.on('timeout', () => finish('offline'));
            socket.on('error', () => finish('offline'));
            return;
        }

        try {
            // Simple probe
            const url = require('url');
            const parsedUrl = url.parse(service.endpoint);
            const httpMod = parsedUrl.protocol === 'https:' ? https : http;

            const reqHeaders = { ...service.headers, 'x-health-probe': '1' };
            const dummyBody = '{}';

            if (['POST', 'PUT', 'PATCH'].includes(service.method)) {
                if (!reqHeaders['content-type'] && !reqHeaders['Content-Type']) {
                    reqHeaders['Content-Type'] = 'application/json';
                }
                reqHeaders['Content-Length'] = Buffer.byteLength(dummyBody);
            }

            const req = httpMod.request({
                hostname: parsedUrl.hostname,
                port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
                path: parsedUrl.path,
                method: service.method, // Try with configured method
                headers: reqHeaders,
                agent: false, // 禁用连接池保持，以免长时间霸占串行带宽
                timeout: 5000 // 5s timeout
            }, res => {
                // Any HTTP response means the target server is listening and reachable.
                // Even 400, 404, 405, or 500 means it processed our health probe.
                service.status = 'online';
                service.lastCheck = Date.now();
                // 恢复为强力销毁连接，防止继续下载 Body 数据拖慢整个底层串口总线
                res.destroy();
            });

            req.on('error', (err) => {
                service.status = 'offline';
                service.lastCheck = Date.now();
                // this.logger.debug(`Service ${service.id} check failed: ${err.message}`);
            });

            req.on('timeout', () => {
                req.destroy();
                service.status = 'offline';
                service.lastCheck = Date.now();
            });

            if (['POST', 'PUT', 'PATCH'].includes(service.method)) {
                req.write(dummyBody);
            }

            req.end();

        } catch (err) {
            service.status = 'offline';
            service.lastCheck = Date.now();
        }
    }

    /**
     * Broadcast discovery query
     */
    broadcastDiscovery() {
        // Fire and forget, ignore timeouts to prevent unhandled rejections
        return this.queryRemoteServices().catch(err => {
            this.logger.debug('Broadcast discovery timeout (expected if no peers)');
        });
    }

    /**
     * Broadcast local service registry announcement to all peers
     */
    broadcastLocalServices() {
        const network = (this.identity && this.identity.network) || '';
        const nodeName = (this.identity && this.identity.nodeName) || '';
        const nodeId = (this.identity && this.identity.nodeId) || '';
        const nodeIp = getLocalLanIp();

        const services = Array.from(this.localServices.values()).map(s => {
            const globalId = (network && nodeName)
                ? `${network}/${nodeName}/${s.id}`
                : (network ? `${network}/${s.id}` : s.id);

            return {
                id: s.id,
                globalId,
                name: s.name,
                description: s.description,
                version: s.version,
                mode: s.mode,
                method: s.method,
                enabled: s.enabled,
                params: s.params,
                status: s.status,
                network,
                nodeName,
                nodeId,
                nodeIp,
                targetHost: this._resolveServiceTargetHost(s, nodeIp)
            };
        });

        const resp = JSON.stringify({
            id: 'announce_' + Date.now(),
            services,
            network,
            nodeName,
            nodeId,
            nodeIp
        });

        try {
            if (this.routeEngine) {
                this.routeEngine.send({
                    type: PT.LIST,
                    dst: '*',
                    payload: Buffer.from(resp),
                    priority: 1
                });
            } else if (this.scheduler) {
                this.scheduler.enqueue(PT.LIST, 0, Buffer.from(resp), 1);
            }
        } catch (err) {
            this.logger.warn('Failed to broadcast local services:', err.message);
        }
    }

    // =========================================================================
    // Transparent Virtual Port Management (Nginx-style proxy_pass listeners)
    // =========================================================================

    loadVirtualPortsFromConfig(cfg) {
        const list = cfg.has('services.virtualPorts') ? cfg.get('services.virtualPorts') : [];
        if (!Array.isArray(list)) return;

        for (const item of list) {
            if (item && item.port && item.serviceId && item.enabled !== false) {
                this.startVirtualPort(item, false);
            }
        }
        if (list.length > 0) {
            this.logger.info(`Loaded ${this.virtualPorts.size} virtual port mappings`);
        }
    }

    startVirtualPort({ port, serviceId, host = '0.0.0.0', timeout = 60000, type }, persist = true) {
        const portNum = parseInt(port, 10);
        if (!portNum || portNum < 1 || portNum > 65535) {
            throw new Error(`Invalid port number: ${port}`);
        }
        if (!serviceId) {
            throw new Error('serviceId is required');
        }

        if (this.virtualPorts.has(portNum)) {
            const existing = this.virtualPorts.get(portNum);
            throw new Error(`端口 ${portNum} 已被服务 [${existing.serviceId}] 占用，请更换其他端口`);
        }

        // 推断端口类型（http | tcp）
        let portType = (type === 'tcp' || type === 'http') ? type : null;
        if (!portType) {
            let remote = this.remoteServices.get(serviceId);
            if (!remote) {
                for (const svc of this.remoteServices.values()) {
                    if (svc.globalId === serviceId) {
                        remote = svc;
                        break;
                    }
                }
            }
            portType = (remote && remote.mode === 'tcp') ? 'tcp' : 'http';
        }

        const entry = {
            port: portNum,
            serviceId,
            type: portType,
            host: host || '0.0.0.0',
            timeout,
            active: false,
            error: null,
            requestCount: 0,
            server: null,
            serverV6: null
        };

        if (portType === 'tcp') {
            if (!this.tunnelService) {
                throw new Error('TunnelService 未初始化，无法启动 TCP 映射');
            }
            const { targetDst, actualServiceId } = this._resolveTarget(serviceId);
            if (!targetDst) {
                throw new Error(`无法解析远程 TCP 服务目标节点: ${serviceId}`);
            }

            this.virtualPorts.set(portNum, entry);
            try {
                this.tunnelService.startTcpPort({
                    port: portNum,
                    serviceId,
                    targetNode: targetDst,
                    actualServiceId,
                    host: entry.host,
                    onStatus: (active, error) => {
                        entry.active = active;
                        entry.error = error;
                        this.emit('virtual_ports_updated', this.getVirtualPorts());
                    },
                    onConnection: () => {
                        entry.requestCount++;
                    }
                });
            } catch (err) {
                this.virtualPorts.delete(portNum);
                throw err;
            }

            if (persist) {
                this._persistVirtualPorts();
            }
            return true;
        }

        const requestHandler = (req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', async () => {
                entry.requestCount++;
                const bodyBuffer = Buffer.concat(chunks);
                const forwardHeaders = { ...req.headers };
                if (!forwardHeaders['x-forwarded-for'] && !forwardHeaders['X-Forwarded-For']) {
                    const rawRemote = String((req.socket && req.socket.remoteAddress) || '')
                        .replace(/^::ffff:/i, '')
                        .trim();
                    const resolvedIp = (!rawRemote || rawRemote === '127.0.0.1' || rawRemote === '::1')
                        ? getLocalLanIp()
                        : rawRemote;
                    if (resolvedIp) {
                        forwardHeaders['x-forwarded-for'] = resolvedIp;
                    }
                }
                try {
                    const result = await this.pullTransparent(serviceId, {
                        method: req.method,
                        rawUrl: req.url,
                        headers: forwardHeaders,
                        bodyBuffer
                    }, timeout);

                    const outHeaders = { ...result.headers };
                    if (Buffer.isBuffer(result.body)) {
                        outHeaders['content-length'] = result.body.length;
                    }
                    res.writeHead(result.statusCode || 200, outHeaders);
                    res.end(result.body);
                } catch (err) {
                    if (!res.headersSent) {
                        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
                    }
                    res.end(JSON.stringify({ error: `Proxy Error: ${err.message}` }));
                }
            });
            req.on('error', (err) => {
                if (!res.headersSent) {
                    res.writeHead(400, { 'content-type': 'application/json' });
                }
                res.end(JSON.stringify({ error: err.message }));
            });
        };

        const server = http.createServer(requestHandler);

        server.on('error', (err) => {
            entry.active = false;
            entry.error = err.message;
            this.logger.error(`[VirtualPort] Listen failed on ${entry.host}:${portNum}: ${err.message}`);
            this.emit('virtual_ports_updated', this.getVirtualPorts());
        });

        server.listen(portNum, entry.host, () => {
            entry.active = true;
            entry.error = null;
            this.logger.info(`[VirtualPort] Listening http://${entry.host}:${portNum} -> ${serviceId}`);
            this.emit('virtual_ports_updated', this.getVirtualPorts());
        });

        entry.server = server;

        // 兼容 Node 18+ 下 localhost 优先解析为 ::1 的场景，伴随监听 IPv6 回环（禁用 IPv6 时静默忽略）
        if (entry.host === '0.0.0.0' || entry.host === '127.0.0.1') {
            try {
                const serverV6 = http.createServer(requestHandler);
                serverV6.on('error', () => {
                    entry.serverV6 = null;
                });
                serverV6.listen(portNum, '::1', () => {
                    this.logger.debug(`[VirtualPort] Companion IPv6 loopback listening http://[::1]:${portNum} -> ${serviceId}`);
                });
                entry.serverV6 = serverV6;
            } catch (e) { /* ignore when IPv6 is unavailable */ }
        }

        this.virtualPorts.set(portNum, entry);

        if (persist) {
            this._persistVirtualPorts();
        }
        return true;
    }

    stopVirtualPort(port, persist = true) {
        const portNum = parseInt(port, 10);
        const entry = this.virtualPorts.get(portNum);
        if (entry) {
            if (entry.type === 'tcp') {
                if (this.tunnelService) {
                    this.tunnelService.stopTcpPort(portNum);
                }
            } else {
                if (entry.server) {
                    try {
                        entry.server.close();
                    } catch (e) { /* ignore */ }
                }
                if (entry.serverV6) {
                    try {
                        entry.serverV6.close();
                    } catch (e) { /* ignore */ }
                }
            }
            this.virtualPorts.delete(portNum);
            this.logger.info(`[VirtualPort] Stopped listener on port ${portNum}`);
            this.emit('virtual_ports_updated', this.getVirtualPorts());
        }
        if (persist) {
            this._persistVirtualPorts();
        }
    }

    getVirtualPorts() {
        return Array.from(this.virtualPorts.values()).map(v => ({
            port: v.port,
            serviceId: v.serviceId,
            type: v.type || 'http',
            host: v.host,
            timeout: v.timeout,
            active: v.active,
            error: v.error,
            requestCount: v.requestCount
        }));
    }

    _persistVirtualPorts() {
        try {
            let currentConfig = {};
            if (fs.existsSync(this.configPath)) {
                currentConfig = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
            }
            if (!currentConfig.services) currentConfig.services = {};
            currentConfig.services.virtualPorts = this.getVirtualPorts().map(v => ({
                port: v.port,
                serviceId: v.serviceId,
                type: v.type || 'http',
                host: v.host,
                timeout: v.timeout,
                enabled: true
            }));
            fs.writeFileSync(this.configPath, JSON.stringify(currentConfig, null, 2), 'utf8');
        } catch (err) {
            this.logger.error('Failed to persist virtualPorts config', err);
        }
    }
}

module.exports = HttpProxyService;
