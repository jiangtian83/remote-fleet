# Remote Fleet（远程舰队）

把自己的几台电脑连成一张网：**远程控制**、**跨机剪贴板**、**磁盘只读互读**、**任意文件在线预览**。

点对点直连：不需要账号、不需要公网 IP、没有中心服务器保存你的任何数据。一条 **6 位连接码**配对一次即可；装到哪台电脑，检测到新版都会自己升级。

> 作者：**江天（楠哥）** · 博客 <https://jiangtian.top> · 官方下载页 <https://jiangtian.top/nb/remote-fleet/>
> 许可证：**MIT**（见 [LICENSE](./LICENSE)）

---

## 界面预览

**远程控制** —— 浏览器里直接操作对方桌面；画质、剪贴板、传文件、全屏都在一条工具栏里，画面右下角提示剪贴板已同步。

![远程控制：正在操控另一台电脑，截图已同步到被控端剪贴板并直接粘贴](docs/screenshots/02-remote-control.jpg)

| 设备页（只有「设备」「文件」两个页签） | 文件互读（只读浏览对方共享目录） |
|---|---|
| ![设备页：局域网自动发现的两台电脑，6 位连接码](docs/screenshots/01-devices.jpg) | ![文件页：浏览对方共享目录，可预览可下载](docs/screenshots/03-files.jpg) |

**任意文件在线预览** —— 点一下就看，不用下载、不用装 Office：

| Word（.docx） | Excel（.xlsx，多工作表） |
|---|---|
| ![Word 在线预览：标题、表格、内嵌图片](docs/screenshots/04-preview-docx.jpg) | ![Excel 在线预览：日期格式、合计行](docs/screenshots/05-preview-xlsx.jpg) |

| PPT（.pptx，按页渲染） | 视频（自动识别音轨并说明为什么没声音） |
|---|---|
| ![PPT 在线预览：逐页标题、要点、配图](docs/screenshots/06-preview-pptx.jpg) | ![视频在线预览：提示源文件没有音轨](docs/screenshots/07-preview-video.jpg) |

**被控端一定看得见** —— 谁在连、连了多久都显示在屏幕上，可收起成小图标，也能一键断开或连按 3 次 Esc 强制断开。

![被控端浮窗：另一台电脑正在控制本机 00:01](docs/screenshots/08-guard.jpg)

---

## 核心功能

| # | 功能 | 说明 |
|---|------|------|
| 1 | **远程控制** | 浏览器里直接操作对方桌面。抓屏与编码并行、点击后立刻补帧，1080p 实测 15–20 fps、点击到画面反馈约 0.1 秒；画质自动升降档，也可手动锁定。工具栏：诊断 / 画质 / 仅查看 / 发送剪贴板 / 剪贴板互通 / 上传 / 下载 / 全屏 / 释放控制。 |
| 2 | **跨机剪贴板** | **不用进远程控制**：设备卡片上点「发剪贴板 / 取剪贴板」，或打开「设置 → 跨机剪贴板 → 自动同步」，本机复制的文字 / 图片 / 文件会**直接写进对方系统剪贴板**——文件按原生 `CF_HDROP`（与资源管理器 Ctrl+C 一致）写入，在微信 / 飞书聊天框里 Ctrl+V 直接是文件卡片、可直接发送，不会变成路径文字。远程控制会话里两边剪贴板同样默认互通。 |
| 3 | **磁盘只读互读** | 配对后互相可见对方共享出来的目录，浏览、缩略图、下载都在浏览器里完成。**只读**：不能写、不能删；系统盘默认隐藏，共享哪个目录自己勾。 |
| 4 | **任意文件在线预览** | Word / Excel / PPT 在浏览器里直接渲染（纯前端解析，不经服务器转换）；PDF、图片、视频、音频原生播放；txt / 日志 / 代码 / JSON / XML 自动识别 UTF-8 与 GBK；CSV 显示成表格；未知类型给文件信息与十六进制文件头。视频会**自动识别音轨**——源文件无声或音轨是浏览器解不了的 AC-3，会在播放器下方说明原因。 |
| 5 | **设备发现与配对** | 同一局域网 UDP 自动发现，不用记 IP；6 位连接码输一次即配对；跨公网可经中继（中继只转发密文）。 |
| 6 | **自动更新** | 启动 15 秒后查一次，之后每 10 分钟巡检；发现同网段或已配对设备版本更高时立即触发检查。下载后核对 SHA-256 与大小并做语法检查，只在空闲时安装重启，旧文件备份在 `data/update/backup`。 |
| 7 | **安全与审计** | 端到端加密；被控端屏幕右上角**一定**显示浮窗（谁在连、连了多久、可一键断开、连按 3 次 Esc 强制断开）；文件只读；会话与文件读取记录只存在本机。 |
| 8 | **极简界面** | 只有「设备」「文件」两个页签，控制台只监听本机 `127.0.0.1`。Windows 10/11 与 macOS（Intel / Apple Silicon）通用。 |

---

## 快速开始

### 1) 装 Node.js 22（每台电脑一次）

到 <https://nodejs.org> 安装 22 LTS，终端里 `node -v` 能看到 `v22.x` 即可。这是唯一的依赖。

### 2) 启动

```bash
git clone https://github.com/jiangtian83/remote-fleet.git
cd remote-fleet

# Windows：双击 start-fleet.bat
# macOS / Linux：
./start-fleet.sh
```

首次运行会自动 `npm install`（需要联网）。启动后浏览器自动打开本机控制台 <http://127.0.0.1:17601>，页面顶部就是这台电脑的**设备名与 6 位连接码**。

> Windows 启动脚本 `start-fleet.bat` 必须是 **CRLF 换行**（仓库已用 `.gitattributes` 锁定）。如果双击后报 `'f' is not recognized`、`'--no-audit' is not recognized` 之类的错，说明脚本被转成了 LF 换行（Git 客户端 / 编辑器 / 解压工具常见），重新下载压缩包即可。

> **不要在 WSL 里装依赖。** `node-screenshots` 与 `sharp` 的原生包是按平台分发的可选依赖：在 WSL（Linux）里 `npm install` 只会装 Linux 版，之后用 Windows 的 Node 运行就会报 `Cannot find native binding`。
> peer-v13 起程序会自愈：启动时发现缺本平台原生包，会自动用**本机** npm 补装并重启进程；补不上也不会崩，控制台顶部会显示中文提示（此时控制台 / 中继 / 文件互读照常，只有「被控」和「键鼠注入」不可用）。
> 想手动修：在程序目录用 **cmd / PowerShell**（不是 WSL）执行 `npm install`；仍不行就删掉 `node_modules` 和 `package-lock.json` 再 `npm install`。也可以先跑自检：`node fleet/native.js`。
> 另外 `node-screenshots` 要求 **Node.js ≥ 20**，版本过低时同样会给出提示。

> **WSL 里也能启动了（peer-v14 起）**：WSLg 的 Wayland 合成器协议版本与 `xcap/libwayshot` 不兼容，会在启动时抛 `UnsupportedVersion` 并让 Rust 直接 abort（JS 捕获不到）。`start-fleet.sh` 与 `fleet/native.js` 会自动检测 WSL，清除 `WAYLAND_DISPLAY`、设 `XDG_SESSION_TYPE=x11`，强制使用 WSLg 自带的 XWayland（X11）后端；同时首次截图探测在独立子进程里进行，即使图形会话不兼容也不会再整程序崩溃，而会降级运行并在控制台给出提示。peer-v16 起未安装 `xclip`/`xsel` 时不再每秒刷「读取剪贴板失败」，加了向 Windows 宿主网关定向单播与 UDP 回包以改善 WSL2 设备发现，单个显示器的 `EDID not supported` 也不再导致显示器列表丢失。要获得最完整的被控体验（含键鼠注入），仍推荐在 Windows 侧双击 `start-fleet.bat`。

> **防套娃控制（peer-v16 起）**：一台机器只要处于「被控中」或「中控中（正在控制别人）」，就不允许第三方再接管它，对方会看到「排队中」及排位；当前会话结束后队列自动推进。

### 3) 配对（只做一次）

两台电脑都启动后，同一局域网里对方会自动出现在「设备」页。点「远程控制」或「看文件」，输入对方屏幕上的 6 位连接码即完成配对——一次配对两边互信，之后不用再输。

### 4) 日常使用

- **远程控制**：「设备」页选中电脑 →「远程控制」→ 浏览器里出现对方桌面，鼠标键盘直接用；结束点「释放控制」（对方也可点浮窗「立即断开」或连按 3 次 Esc）。
- **剪贴板**：会话中直接 `Ctrl+C` / `Ctrl+V`；不想互通就在工具栏取消勾选「剪贴板互通」。**不开远程控制也能用**：设备卡片上点「发剪贴板 / 取剪贴板」，或在「设置 → 跨机剪贴板」里打开自动同步。
- **看文件 / 在线预览**：「文件」页选设备 → 逐层打开目录 → 点文件名或「预览」按钮；「下载」保存到本机。
- **把自己的目录给对方看**：「设置 → 共享空间」勾选目录（系统盘默认隐藏）。
- **跨公网（不装第三方软件）**：两台电脑各自在「设置 → 手动添加设备 / 中继」里填同一个中继地址 `公网IP:17600` 即可。中继可以自己一键搭（`start-relay.bat` / `./start-relay.sh`），详见下面的 [跨网段 / 自建中继部署教程](#跨网段--自建中继部署教程peer-v17-起)。中继只转发密文，不持有会话密钥。
- **停止进程**：控制台右上角「停止进程」，二次确认后优雅退出本机进程并关闭控制台标签（也可在终端按 `Ctrl+C`）；重新运行 `start-fleet.bat` / `./start-fleet.sh` 即可再次启动。
- **不堆积标签**：程序启动或更新重启时会检测已打开的控制台标签，直接复用并刷新；同一浏览器重新打开控制台时，旧标签会自动退场，不会越开越多。
- **自动更新**：「设置 → 软件更新」，默认开启，可手动「检查更新 / 立即更新」。

---

## 跨网段 / 自建中继部署教程（peer-v17 起）

两台电脑不在同一局域网、又不想装 Tailscale / ZeroTier 之类第三方软件时，用压缩包里自带的独立中继 `relay/server.mjs`。它只转发端到端加密后的密文，**不持有会话密钥**，看不到画面、剪贴板和文件；直连可达时仍然优先点对点直连。

### 方式一：直接用朋友已架好的中继（不用部署）

自己什么都不用装：打开「设置 → 手动添加设备 / 中继」，填对方给的 `公网IP:17600`（或域名）并保存。看到名字带 `Relay`、状态「在线」的节点就是接上了；两台电脑各自添加同一个中继后，在「设备」页互相看到对方，输一次 6 位连接码配对即可。

### 方式二：一键启动中继（任意一台有公网 IP 的电脑）

把 `remote-fleet-peer.zip` 解压到中继机器（Windows / macOS / Linux 均可，需 Node.js 16+，推荐 22）：

```bash
# Windows：双击 start-relay.bat
# macOS / Linux：
./start-relay.sh
```

首次会自动补装 `ws`，终端打印 `hubId=... 监听 0.0.0.0:17600 名称=RF Relay` 即启动成功。接着让这台机器的 **TCP 17600 入站** 可达：

- Windows：Windows Defender 防火墙 → 入站规则 → 放行 TCP 17600；
- 云服务器：除了系统防火墙，**还必须在云厂商控制台放行安全组入站 TCP 17600**（阿里云 / 腾讯云 / 华为云均如此）。只改系统防火墙、忘改安全组是最常见的「连不上」原因；
- 家用宽带没有公网 IP 时，用有公网 IP 的云服务器，或在路由器上给中继机做端口映射。

### 方式三：Linux 云服务器常驻（systemd，适合长期用）

只需 3 个文件：`relay/server.mjs`、`fleet/identity.js`、`package.json`（内容含 `"type":"module"` 与 `ws` 依赖）：

```bash
mkdir -p /opt/rf-relay/relay /opt/rf-relay/fleet
# 上传 relay/server.mjs、fleet/identity.js 到对应目录
# /opt/rf-relay/package.json 内容：{"type":"module","dependencies":{"ws":"^8.23.4"}}
cd /opt/rf-relay && npm install ws@8 --no-audit --no-fund
```

创建 `/etc/systemd/system/rf-relay.service`：

```ini
[Unit]
Description=Remote Fleet Relay Hub
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/rf-relay
Environment=RF_RELAY_NAME=我的中继
Environment=RF_RELAY_PUBLIC=你的公网IP或域名
ExecStart=/usr/bin/node /opt/rf-relay/relay/server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now rf-relay
systemctl status rf-relay --no-pager
firewall-cmd --add-port=17600/tcp --permanent && firewall-cmd --reload
```

> `package.json` **必须**带 `"type":"module"`，否则 `fleet/identity.js` 会被 Node 当 CommonJS 解析，报 `SyntaxError: Cannot use import statement outside a module`。

### 两台电脑接入

1. 两台都启动 Remote Fleet，各自在「设置 → 手动添加设备 / 中继」填 `中继IP:17600`（填同一个）。
2. 回到「设备」页，会看到 `Relay` 节点在线；两台通过中继目录互相看到对方，点「远程控制」或「看文件」，输入对方 6 位连接码配对一次即可。
3. 也可以拿一台已公网可达的电脑直接当中继：控制台「设置 → 允许作为中继转发」打开，并在「对外可达地址」填自己的 `公网IP:17600`，效果相同。

### 自检与排错

| 现象 | 排查 |
|---|---|
| 添加中继提示「超时 / 无法连接」 | 先查云安全组和系统防火墙是否放行**入站 TCP 17600**；中继机执行 `ss -lntp` 确认 17600 在监听；客户端执行 `nc -vz 中继IP 17600`（Windows：`Test-NetConnection 中继IP -Port 17600`） |
| 中继机报 `Cannot find module 'ws'` | 在中继目录执行 `npm install ws@8` |
| 服务反复重启、日志有 `Cannot use import statement` | 检查中继目录 `package.json` 是否含 `"type":"module"` |
| 能看到中继但看不到另一台电脑 | 确认两台都成功接入同一个中继（启动日志有「已接入中继」），且两台都填了同一个中继地址 |

### 中继环境变量

| 变量 | 作用 |
|---|---|
| `RF_RELAY_PORT` | 中继监听端口，默认 `17600` |
| `RF_RELAY_NAME` | 中继在设备列表里的显示名，默认 `RF Relay` |
| `RF_RELAY_PUBLIC` | 对外可达 IP / 域名，写进目录方便客户端识别 |
| `RF_RELAY_CONFIG` | 中继身份证书保存路径，默认 `relay/relay-config.json` |
| `RF_RELAY_HOST` | 监听地址，默认 `0.0.0.0` |

中继与客户端之间使用 mTLS 双向证书认证，证书指纹即 `hubId`；中继只按设备 ID 转发密文，不参与加解密。

---

## 端口与网络

| 用途 | 默认 | 说明 |
|------|------|------|
| 节点服务 | `wss://0.0.0.0:17600` | `/peer` 直连，`/relay` 中继（`RF_PORT` 可改） |
| 独立中继（Hub） | `wss://0.0.0.0:17600` | `relay/server.mjs`，入站 TCP 17600（`RF_RELAY_PORT` 可改） |
| 局域网发现 | UDP `17601` | `RF_DISCOVERY_PORT` 可改 |
| 控制台 | `http://127.0.0.1:17601` | **仅本机可访问**（`RF_CONSOLE_PORT` 可改） |
| 中继/管理服务端 | `http://0.0.0.0:8080` | `npm run server`（`PORT`、`OPERATOR_TOKEN` 可改） |

---

## 目录结构

```
fleet/            一体端主程序（装在哪台，哪台既能控人也能被控）
  index.js        节点服务 + 控制台服务 + 协议与业务逻辑
  fs.js           远端文件流（按需分段读取，支持 Range）
  shares.js       共享空间（只读）
  guard.js        被控端浮窗
  group.js        设备群
  identity.js     设备身份与配对
  native.js       原生依赖自检 / 自愈（缺本平台原生包时自动补装并重启）
  updater.js      自动更新
  console/        控制台前端：app.js（设备/文件/设置）、viewer.js（预览弹窗）、
                  office.js（纯前端 docx / xlsx / pptx / csv 渲染）
agent/            旧版被控端（index.js）与 macOS 原生指针/浮窗（pointer-mac.js、native/）
relay/            独立中继服务端（server.mjs，跨网段/跨公网转发密文）
server/           中继 / 管理服务端（npm run server）
shared/           协议常量
scripts/          冒烟测试
start-fleet.bat   Windows 启动脚本
start-fleet.sh    macOS / Linux 启动脚本
start-relay.bat   Windows 一键启动中继
start-relay.sh    macOS / Linux 一键启动中继
```

运行时产生、**不会**进仓库的内容：`fleet/config.json`（连接码与配对关系）、`fleet/audit.jsonl`（审计日志）、`fleet/clip/`（剪贴板缓存）、`data/`（状态、更新备份、下载缓存）、`agent/config.json`、`server/state.json`。

---

## 常用环境变量

| 变量 | 作用 |
|------|------|
| `RF_PORT` / `RF_CONSOLE_PORT` / `RF_DISCOVERY_PORT` | 节点端口 / 控制台端口 / UDP 发现端口 |
| `RF_NAME` | 本机显示名 |
| `RF_NO_OPEN=1` | 启动时不自动打开浏览器 |
| `RF_UPDATE_URL` | 覆盖更新清单地址 |
| `RF_UPDATE_NO_AUTO=1` | 关闭自动检查更新 |
| `RF_UPDATE_NO_RESTART=1` | 更新后不自动重启 |
| `RF_UPDATE_INITIAL_MS` | 首次检查更新的延迟（毫秒） |
| `RF_CONFIG` | 指定配置文件路径 |
| `RF_RELAY_PORT` / `RF_RELAY_NAME` / `RF_RELAY_PUBLIC` / `RF_RELAY_CONFIG` / `RF_RELAY_HOST` | 独立中继 `relay/server.mjs` 的端口 / 显示名 / 对外地址 / 证书路径 / 监听地址 |

---

## 自动更新说明（重要）

默认情况下，程序会定期访问官方更新清单
`https://jiangtian.top/nb/remote-fleet/latest.json`，发现版本号更高时下载 zip、校验 SHA-256 与大小、对包内程序做语法检查，**只在空闲（没有进行中的会话）时**替换并重启。

- 不想联网检查：`RF_UPDATE_NO_AUTO=1`，或在「设置 → 软件更新」里关掉开关。
- 想用自己的更新源：`RF_UPDATE_URL=https://你的域名/latest.json`（或写进 `fleet/config.json` 的 `updateUrl`）。
- 任何一步失败都会保留旧版本继续运行；旧文件备份在 `data/update/backup`。

---

## 测试

```bash
npm run check          # 全部源文件语法检查
npm run smoke          # 主流程冒烟（设备发现 / 配对 / 远程控制 / 更新）
npm run smoke:share    # 共享空间与只读约束
npm run smoke:clip     # 跨机剪贴板
npm run smoke:files    # 远端文件读取与预览接口
npm run smoke:update   # 自动更新与「发现新版设备立即升级」
```

冒烟测试会在项目目录下创建 `.tmp-*` 临时目录（已加入 `.gitignore`）。

---

## 安全设计

- **点对点优先**：同一局域网直连，跑满内网带宽；跨公网经中继也只转发密文。
- **端到端加密**：配对后所有指令、画面、剪贴板、文件都走加密通道。
- **被控一定看得见**：被控端浮窗置顶显示，不能偷偷连接；可「立即断开」或连按 3 次 Esc。
- **文件只读**：共享目录只能读和下载。
- **本机可审计**：最近会话与文件读取记录只存在本机。
- **预览只读**：在线预览全在前端解析，文档里的宏和脚本不会被执行；HTML 只按纯文本显示。

---

## 已知限制

- 定位是办公、看资料、传东西，**不是** 4K 60 帧游戏串流。
- 旧版二进制 Office（`.doc` / `.xls` / `.ppt`）无法在浏览器里渲染，会提示另存为新格式或下载查看。
- 在线预览有大小上限：文本 2 MB、Office 80 MB、CSV 15 MB，超出提示下载。
- 浏览器解不了的音轨（如杜比 AC-3 / E-AC-3）只有画面没有声音，会明确提示。
- Linux 可运行基础功能，但剪贴板图片/文件支持受限，暂不保证与 Windows / macOS 一致。
- macOS 首次被控需要在「系统设置 → 隐私与安全性」里授予「屏幕录制」与「辅助功能」权限。

---

## 许可证

[MIT](./LICENSE) · Copyright (c) 2026 **江天（楠哥）** · <https://jiangtian.top>

欢迎提 issue 与 PR。
