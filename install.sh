#!/usr/bin/env bash
# 潮信 TideSign (dsh-tidesign) macOS / Linux 一键安装 / 卸载脚本（用于 DeepSeek Harness 桌面端）
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME/profiles/desktop"
LINK_MODE=0
UNINSTALL=0
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE_DIR="$2"; shift 2 ;;
    --link) LINK_MODE=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      echo "用法: ./install.sh [--profile <path>] [--link] [--uninstall] [--dry-run]"
      exit 0
      ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

PLUGINS_DIR="$DSH_HOME/plugins"
PLUGIN_TARGET="$PLUGINS_DIR/dsh-tidesign"
MOD_TARGET="$PROFILE_DIR/node_modules/dsh-tidesign"
PROFILE_PKG="$PROFILE_DIR/package.json"

echo ""
echo "=== 潮信 TideSign (dsh-tidesign) 安装工具 ==="
echo "源码目录 : $REPO_ROOT"
echo "DSH 配置 : $PROFILE_DIR"
echo ""

if [[ ! -f "$PROFILE_PKG" ]]; then
  echo "[提示] 未找到 DSH 桌面端配置文件：$PROFILE_PKG"
  echo "       请先安装并启动过一次 DeepSeek Harness，或通过 --profile 指定目录。"
  echo "       如果你没有使用 DSH，也可以直接运行 npm start 独立体验，或接入 mcp/tidesign-mcp.mjs！"
  exit 1
fi

command -v node >/dev/null 2>&1 || { echo "[错误] 未找到 node，请先安装 Node.js >= 22.5.0"; exit 1; }

update_pkg() {
  local remove_flag="$1"
  node - "$PROFILE_PKG" "$remove_flag" <<'EOF'
import fs from 'node:fs';
const p = process.argv[2];
const remove = process.argv[3] === '1';
const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
pkg.dependencies = pkg.dependencies || {};
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
if (remove) {
  delete pkg.dependencies['dsh-tidesign'];
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((x) => x !== 'dsh-tidesign');
} else {
  pkg.dependencies['dsh-tidesign'] = 'file:../../plugins/dsh-tidesign';
  if (!pkg.dsh.profile.bundles.includes('dsh-tidesign')) {
    pkg.dsh.profile.bundles.push('dsh-tidesign');
  }
}
fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
EOF
}

copy_plugin() {
  local dest="$1"
  mkdir -p "$dest"
  for item in package.json cordis.patch.yml LICENSE README.md CHANGELOG.md tidesign.config.example.json lib assets mcp scripts; do
    if [[ -e "$REPO_ROOT/$item" ]]; then
      cp -R "$REPO_ROOT/$item" "$dest/$item"
    fi
  done
}

if [[ "$DRY_RUN" == "1" ]]; then
  echo "[DRY-RUN] 预览模式：目标为 $PLUGIN_TARGET 与 $MOD_TARGET，注册文件 $PROFILE_PKG。"
  exit 0
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
cp "$PROFILE_PKG" "$PROFILE_PKG.bak-$STAMP"
echo "[备份] 已备份原配置 -> $PROFILE_PKG.bak-$STAMP"

rm -rf "$MOD_TARGET" "$PLUGIN_TARGET"

if [[ "$UNINSTALL" == "1" ]]; then
  update_pkg 1
  echo "[完成] 已卸载 dsh-tidesign（记忆库 ~/.dsh/memory-galaxy 保留未动）。请重启 DeepSeek Harness。"
  exit 0
fi

mkdir -p "$PLUGINS_DIR" "$PROFILE_DIR/node_modules"
if [[ "$LINK_MODE" == "1" ]]; then
  ln -s "$REPO_ROOT" "$PLUGIN_TARGET"
  ln -s "$PLUGIN_TARGET" "$MOD_TARGET"
  echo "[链接] 已建立软链接：$MOD_TARGET -> $PLUGIN_TARGET -> $REPO_ROOT"
else
  copy_plugin "$PLUGIN_TARGET"
  copy_plugin "$MOD_TARGET"
  echo "[复制] 已安装插件文件至 $PLUGIN_TARGET 与 $MOD_TARGET"
fi

update_pkg 0
echo "[登记] 已将 dsh-tidesign 写入 $PROFILE_PKG（其余插件原样保留）"

echo ""
node "$REPO_ROOT/scripts/doctor.mjs" || true
echo "下一步：重启 DeepSeek Harness，在左侧栏点击「潮信」即可打开 3D 记忆星图与五页工作台！"
