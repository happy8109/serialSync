#!/usr/bin/env bash
# ==============================================================================
# SerialSync - Debian 13 (及通用 Debian/Ubuntu) 串口权限一键授权脚本
# 用途：将当前用户（或指定用户）加入 dialout 用户组，解决 /dev/ttyUSB*、/dev/ttyACM*、
#       /dev/ttyS* 等串口设备打开时报 EACCES: permission denied 的问题。
# 用法：
#   ./setup-serial.sh           # 为当前登录用户授权（无需手动 chmod）
#   ./setup-serial.sh <用户名>  # 为指定用户授权
#   （若通过压缩包等非 Git 方式拷贝且无执行权限，可直接运行：bash setup-serial.sh）
# ==============================================================================

set -euo pipefail

SERIAL_GROUP="dialout"

# 1. 确定目标用户：优先使用命令行参数，其次 SUDO_USER，最后回退到当前用户
TARGET_USER="${1:-${SUDO_USER:-$(id -un)}}"

if ! id "$TARGET_USER" >/dev/null 2>&1; then
  echo "[错误] 用户 '$TARGET_USER' 不存在。" >&2
  exit 1
fi

if ! [[ "$TARGET_USER" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "[错误] 用户名 '$TARGET_USER' 包含非法字符。" >&2
  exit 1
fi

if [ "$TARGET_USER" = "root" ]; then
  echo "[提示] 目标用户为 root，root 默认拥有所有串口设备权限，无需额外授权。"
  echo "       如需为普通用户授权，请使用普通用户执行本脚本，或传入用户名参数："
  echo "       sudo $0 <普通用户名>"
  exit 0
fi

# 2. 检查 dialout 组是否存在
if ! getent group "$SERIAL_GROUP" >/dev/null 2>&1; then
  echo "[错误] 系统中未找到 '$SERIAL_GROUP' 用户组，请确认当前系统为 Debian/Ubuntu 或手动检查 /dev/tty* 所属组。" >&2
  exit 1
fi

# 3. 检查用户是否已在 dialout 组中
if id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx "$SERIAL_GROUP"; then
  echo "[跳过] 用户 '$TARGET_USER' 已在 '$SERIAL_GROUP' 组中，无需重复添加。"
else
  echo "[执行] 正在将用户 '$TARGET_USER' 加入 '$SERIAL_GROUP' 用户组..."
  if [ "$(id -u)" -eq 0 ]; then
    usermod -aG "$SERIAL_GROUP" "$TARGET_USER"
  elif command -v sudo >/dev/null 2>&1 && id -nG "$(id -un)" | tr ' ' '\n' | grep -qx "sudo"; then
    sudo usermod -aG "$SERIAL_GROUP" "$TARGET_USER"
  else
    if ! command -v su >/dev/null 2>&1; then
      echo "[错误] 当前用户无 sudo 权限且未找到 su，请切换 root 后执行：usermod -aG $SERIAL_GROUP $TARGET_USER" >&2
      exit 1
    fi
    echo "[提示] 需要管理员权限，请输入 root 密码："
    su -c "usermod -aG '$SERIAL_GROUP' '$TARGET_USER'"
  fi
  echo "[完成] 已成功将 '$TARGET_USER' 加入 '$SERIAL_GROUP' 组。"
fi

# 4. 展示当前检测到的串口设备及权限（仅作状态参考）
echo ""
echo "--- 当前系统串口设备状态 ---"
FOUND_PORTS=$(ls -l /dev/ttyUSB* /dev/ttyACM* /dev/ttyS* /dev/ttyAMA* 2>/dev/null || true)
if [ -n "$FOUND_PORTS" ]; then
  echo "$FOUND_PORTS"
else
  echo "（暂未检测到 /dev/ttyUSB*、/dev/ttyACM*、/dev/ttyS* 或 /dev/ttyAMA* 设备）"
fi

# 5. 生效提示
echo ""
echo "========================================================================"
echo "重要提示：Linux 用户组变更需要重新登录后才会全局生效！"
echo "  - 方式 1（推荐）：注销当前桌面/SSH 会话并重新登录，或重启系统。"
echo "  - 方式 2（当前终端临时生效）：执行以下命令刷新当前 Shell 组权限："
echo "      newgrp $SERIAL_GROUP"
echo "========================================================================"
