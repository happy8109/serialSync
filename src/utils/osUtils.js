/**
 * osUtils.js
 * 跨平台系统信息安全获取工具
 */

const os = require('os');

let _cachedLocalLanIp;
let _configuredLocalLanIp = '';

/**
 * 安全获取本机主机名。
 * 兼容 Windows 7 + Node.js 18+ 下 uv_os_gethostname 返回 ENOSYS 的异常场景。
 * @returns {string}
 */
function getSafeHostname() {
    try {
        return os.hostname() || process.env.COMPUTERNAME || process.env.HOSTNAME || 'localhost';
    } catch {
        return process.env.COMPUTERNAME || process.env.HOSTNAME || 'localhost';
    }
}

/**
 * 自动探测本机首选非回环物理局域网 IPv4 地址（结果进程级缓存）。
 * 优先过滤常见虚拟网卡并跳过 169.254.* 链路本地地址；无物理网卡时降级取首个非回环 IPv4。
 * @returns {string}
 */
function detectLocalLanIp() {
    if (_cachedLocalLanIp !== undefined) {
        return _cachedLocalLanIp;
    }
    const virtualRe = /vmware|virtualbox|vethernet|docker|hyper-v|wsl|loopback|tailscale|zerotier|tap|tun/i;
    const interfaces = os.networkInterfaces();
    const candidates = [];
    for (const [name, addrs] of Object.entries(interfaces || {})) {
        for (const iface of addrs || []) {
            if (!iface || iface.family !== 'IPv4' || iface.internal) continue;
            if (!iface.address || iface.address.startsWith('169.254.')) continue;
            candidates.push({ name, address: iface.address, isVirtual: virtualRe.test(name) });
        }
    }
    const physical = candidates.find(c => !c.isVirtual);
    _cachedLocalLanIp = (physical || candidates[0] || {}).address || '';
    return _cachedLocalLanIp;
}

/**
 * 设置手动指定的本机局域网 IPv4 地址（留空表示回退至自动探测）。
 * @param {string} ip
 */
function setConfiguredLocalIp(ip) {
    _configuredLocalLanIp = String(ip || '').trim();
}

/**
 * 获取当前生效的本机局域网 IPv4 地址（优先使用手动配置值，否则自动探测）。
 * @returns {string}
 */
function getLocalLanIp() {
    return _configuredLocalLanIp || detectLocalLanIp();
}

module.exports = {
    getSafeHostname,
    detectLocalLanIp,
    setConfiguredLocalIp,
    getLocalLanIp
};
