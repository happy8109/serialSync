/**
 * utils/configUtils.js
 * 配置文件初始化工具
 */

const fs = require('fs');
const path = require('path');

/**
 * 确保 config/default.json 存在；若缺失且存在模板 default.json.example，则自动复制初始化。
 * 必须在 require('config') 之前调用，避免 node-config 在首次部署时因缺少默认配置而崩溃。
 */
function ensureDefaultConfig() {
    const configDir = process.env.NODE_CONFIG_DIR
        ? path.resolve(process.env.NODE_CONFIG_DIR)
        : path.resolve(__dirname, '../../config');

    const defaultConfigPath = path.join(configDir, 'default.json');
    const exampleConfigPath = path.join(configDir, 'default.json.example');

    if (!fs.existsSync(defaultConfigPath) && fs.existsSync(exampleConfigPath)) {
        fs.copyFileSync(exampleConfigPath, defaultConfigPath);
        console.log(`[Config] 未检测到 ${defaultConfigPath}，已从 default.json.example 自动初始化`);
    }
}

module.exports = {
    ensureDefaultConfig
};
