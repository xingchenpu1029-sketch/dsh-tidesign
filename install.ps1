<#
.SYNOPSIS
  潮信 TideSign (dsh-tidesign) Windows 一键安装 / 卸载脚本（用于 DeepSeek Harness 桌面端）
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Link
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#>
param(
  [string]$ProfileDir = "",
  [switch]$Link,
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HomeDir ".dsh" }
if (-not $ProfileDir) {
  $ProfileDir = Join-Path $DshHome "profiles\desktop"
}
$PluginsDir = Join-Path $DshHome "plugins"
$PluginTarget = Join-Path $PluginsDir "dsh-tidesign"
$NodeModTarget = Join-Path $ProfileDir "node_modules\dsh-tidesign"
$ProfilePkg = Join-Path $ProfileDir "package.json"

Write-Host ""
Write-Host "=== 潮信 TideSign (dsh-tidesign) Windows 安装工具 ===" -ForegroundColor Cyan
Write-Host "源码目录   : $RepoRoot"
Write-Host "DSH 配置   : $ProfileDir"
Write-Host "安装模式   : $(if ($Uninstall) { '卸载' } elseif ($Link) { '目录链接 (Junction)' } else { '独立复制 (推荐)' })"
if ($DryRun) { Write-Host "[DRY-RUN] 预览模式：不会修改任何文件。" -ForegroundColor Yellow }
Write-Host ""

if (-not (Test-Path $ProfilePkg)) {
  Write-Host "[提示] 未找到 DSH 桌面端配置文件：$ProfilePkg" -ForegroundColor Yellow
  Write-Host "       请先安装并启动过一次 DeepSeek Harness，或通过 -ProfileDir 指定你的 profile 目录。"
  Write-Host "       如果你没有使用 DSH，也可以直接运行 `npm start` 启动独立模式，或接入 mcp/tidesign-mcp.mjs！"
  exit 1
}

function Backup-ProfilePkg {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $bak = "$ProfilePkg.bak-$stamp"
  Copy-Item -Force $ProfilePkg $bak
  Write-Host "[备份] 已备份原配置 -> $bak" -ForegroundColor DarkGray
}

function Update-ProfileJson([bool]$Remove) {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) {
    throw "未找到 node 命令，请先安装 Node.js >= 22.5.0 后重试。"
  }
  $js = @"
import fs from 'node:fs';
const p = process.argv[1];
const remove = process.argv[2] === '1';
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
"@
  $tmp = Join-Path $env:TEMP "tidesign-update-pkg-$PID.mjs"
  Set-Content -Path $tmp -Value $js -Encoding UTF8
  try {
    & $node.Source $tmp $ProfilePkg ($(if ($Remove) { '1' } else { '0' }))
    if ($LASTEXITCODE -ne 0) { throw "更新 package.json 失败" }
  } finally {
    Remove-Item -Force $tmp -ErrorAction SilentlyContinue
  }
}

function Remove-TargetPath([string]$PathToRemove) {
  if (-not (Test-Path $PathToRemove)) { return }
  $item = Get-Item $PathToRemove -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    cmd /c rmdir "$PathToRemove" | Out-Null
  } else {
    Remove-Item -Recurse -Force $PathToRemove
  }
}

function Copy-PluginFiles([string]$Dest) {
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  $items = @('package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', 'CHANGELOG.md', 'tidesign.config.example.json', 'lib', 'assets', 'mcp', 'scripts')
  foreach ($name in $items) {
    $srcItem = Join-Path $RepoRoot $name
    if (Test-Path $srcItem) {
      Copy-Item -Recurse -Force $srcItem (Join-Path $Dest $name)
    }
  }
}

if ($Uninstall) {
  if ($DryRun) {
    Write-Host "[DRY-RUN] 将移除 $NodeModTarget 与 $PluginTarget，并从 $ProfilePkg 注销 dsh-tidesign（保留记忆数据库）。"
    exit 0
  }
  Backup-ProfilePkg
  Remove-TargetPath $NodeModTarget
  Remove-TargetPath $PluginTarget
  Update-ProfileJson $true
  Write-Host "[完成] 已卸载 dsh-tidesign 插件注册（你的本地记忆库 ~/.dsh/memory-galaxy 完好保留，未被删除）。" -ForegroundColor Green
  Write-Host "       请重启 DeepSeek Harness 使更改生效。"
  exit 0
}

if ($DryRun) {
  Write-Host "[DRY-RUN] 将安装插件到 $PluginTarget 与 $NodeModTarget，并登记到 $ProfilePkg。"
  exit 0
}

Backup-ProfilePkg
New-Item -ItemType Directory -Force -Path $PluginsDir, (Join-Path $ProfileDir "node_modules") | Out-Null
Remove-TargetPath $NodeModTarget
Remove-TargetPath $PluginTarget

if ($Link) {
  New-Item -ItemType Junction -Path $PluginTarget -Target $RepoRoot | Out-Null
  New-Item -ItemType Junction -Path $NodeModTarget -Target $PluginTarget | Out-Null
  Write-Host "[链接] 已建立 Junction：$NodeModTarget -> $PluginTarget -> $RepoRoot" -ForegroundColor Green
} else {
  Copy-PluginFiles $PluginTarget
  Copy-PluginFiles $NodeModTarget
  Write-Host "[复制] 已安装插件文件至 $PluginTarget 与 $NodeModTarget" -ForegroundColor Green
}

Update-ProfileJson $false
Write-Host "[登记] 已将 dsh-tidesign 写入 $ProfilePkg（其余插件原样保留）" -ForegroundColor Green

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  Write-Host "`n正在运行环境自检..." -ForegroundColor Cyan
  & $nodeCmd.Source (Join-Path $RepoRoot "scripts\doctor.mjs")
}

Write-Host "下一步：重启 DeepSeek Harness，在左侧栏点击「潮信」即可打开 3D 记忆星图与五页工作台！" -ForegroundColor Cyan
