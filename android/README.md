# Remote Fleet 手机被控端（Android App 源码）

让电脑反过来**控制安卓手机**：手机运行本 App 并主动连到电脑的「手机被控端」端口，之后手机作为一台设备出现在电脑控制台的设备列表里，由电脑用鼠标键盘操作。

> ⚠️ **重要说明**：这套安卓源码**没有在本项目的开发环境里编译/真机验证过**（开发机没有 JDK / Android SDK），属于可编译的参考实现；请用 Android Studio 打开 `android/` 目录构建安装，遇到问题按下面的「常见调整」处理。
>
> 如果你只需要「手机当控制端（用手机操作电脑）」，**不需要这个 App**：电脑控制台 → 设置 → 手机接入 → 开启后手机扫码即可（见根目录 README 的《手机接入》一节）。

## 功能

- 手机作为**被控端**：电脑端可看手机屏幕（JPEG 画面，8–12 fps，可按档位调清晰度）、点击、长按（右键）、拖动、滚轮（上下滑动）、打字（写入当前输入框）、退格、回车、返回（Esc）。
- 主动外连电脑（手机 → 电脑），所以只要手机能访问到电脑地址即可：同一 Wi-Fi、手机开热点给电脑、或两端都装 Tailscale 等组网工具用 100.x 地址。
- 配对一次后保存令牌，下次打开自动用令牌连接，无需再填配对码（电脑端把手机移除后失效）。

## 需要准备

1. 电脑端 Remote Fleet 升到 **peer-v24** 及以上。
2. 电脑控制台 →「设置 → 手机被控端（电脑操控 Android 手机）」→ 点「开启手机被控端」：
   - 面板里显示**配对码**（6 位）和若干**地址**（`IP:端口`，默认端口 17650，每个地址都有二维码，可留备用）。
3. Android Studio（建议 Hedgehog / Jellyfish 及以上，JDK 17）。

## 构建与安装

1. Android Studio → **Open** → 选择本目录 `android/`（里面有 `settings.gradle.kts`）。
2. 首次同步会自动下载 Gradle 8.7、Android Gradle Plugin 8.5.2、Kotlin 1.9.24 和依赖（appcompat / core-ktx / okhttp）。
   - 本目录没有附带 `gradle-wrapper.jar` / `gradlew`：Android Studio 打开时会提示生成或自动使用本机 Gradle；也可以在有 Gradle 的机器上执行 `gradle wrapper`。
   - 国内网络同步慢可在 `settings.gradle.kts` 的 `repositories` 里加镜像（如阿里云 `https://maven.aliyun.com/repository/google` 等）。
3. 连接手机（开启 USB 调试）→ 点 **Run**，或 `Build → Build APK(s)` 生成 `app/build/outputs/apk/debug/app-debug.apk` 传到手机安装。
4. 手机最低 **Android 11（API 30）**，targetSdk 34。

## 手机上的使用步骤

1. 打开 App「Remote Fleet 被控端」。
2. 点「**开启无障碍服务**」→ 在系统无障碍设置里找到「Remote Fleet 被控端」并允许（用于注入点击/滑动/文字；不开启只能看画面，不能操作）。
3. 填「电脑地址」（例如 `192.168.1.5:17650`，电脑端设置面板里有）和「6 位配对码」。
4. 点「**授权屏幕录制并开始被控**」→ 系统弹窗点「立即开始/允许」。
5. 通知栏出现「Remote Fleet 被控端」常驻通知即接入成功；可切到后台（建议在系统设置里把本 App 的电池优化设为「不限制」，否则后台可能被系统杀掉）。
6. 电脑端控制台设备列表里会出现「厂商 型号」（ANDROID · 手机被控端），点「远程控制」即可操作手机。
7. 不想被控时：回到 App 点「停止被控」，或在电脑端释放控制（释放后手机保持在线，可再次被控）。

## 协议（与电脑端 `fleet/phone.js` 对应）

明文 WebSocket JSON：`ws://<电脑地址>/phone`

| 方向 | 消息 |
| --- | --- |
| 手机 → 电脑 | `{type:'register', code, deviceId, name, width, height}`（首次）或 `{type:'register', token, deviceId, name, width, height}`（已配对） |
| 电脑 → 手机 | `{type:'registered', ok:true, id, token, name}` / `{type:'registered', ok:false, error}` |
| 电脑 → 手机 | `auth` → 手机回 `auth_ack{ok, deviceId, name, os, screen, monitors, idleTimeoutMs}` |
| 电脑 → 手机 | `claim` → 手机回 `claim_ack{ok, viewOnly, monitors, idleTimeoutMs}`（无录屏权限时 `ok:false, reason`） |
| 电脑 → 手机 | `subscribe{level, ...}` → 调整清晰度档位（0 省流 720px/8fps，1 标清 960px/10fps，2 高清 1280px/10fps，3 超清 1440px/12fps） |
| 手机 → 电脑 | `frame{seq, ts, width, height, sourceWidth, sourceHeight, stats, data}`（`data` 为 Base64 JPEG） |
| 电脑 → 手机 | `input{event}` → 手机回 `input_ack{ok, t0, message?}` |
| 电脑 → 手机 | `release` → 手机回 `ended{reason:'released-by-user'}` 并停止推流 |

## 已知限制（安卓系统本身的约束，不是 bug）

- **每次开始被控都要用户确认屏幕录制**（Android 11+ 系统强制），无法绕过；App 被系统杀死或重启后需要重新点开始。
- 安卓不允许普通应用注入硬件按键：`Ctrl/Alt/Shift/Tab` 等组合键、系统键盘级快捷键**不支持**；文字通过无障碍把内容写进当前焦点输入框（整段替换/追加，不是逐键模拟），某些 App 的输入框（尤其安全键盘、银行/支付类界面）会拒绝无障碍写入。
- **带 FLAG_SECURE 的界面**（部分支付、视频、密码输入页）录出来是黑屏，这是系统限制。
- 锁屏界面无法被远程解锁（没有密码/生物识别注入）。
- 鼠标移动只更新「悬停位置」，在松手时按是否移动判定点击/长按/拖动。
- 相机、游戏等对手势时序敏感的界面可能不精确；**没有声音**；**没有剪贴板 / 文件传输**（手机会话里控制台已自动隐藏这些按钮）。
- 网络为局域网明文 `ws://`（仅限可信网络使用，不用时就关掉电脑端的「手机被控端」开关）；外网/跨网请两端装 Tailscale 等组网工具后用 100.x 地址，或在你自己的安全隧道里使用。

## 常见调整

- 最低版本想降到 Android 10（API 29）：`app/build.gradle.kts` 里 `minSdk = 29`，并把 `MainActivity` 里的录屏授权回调 / `PhoneService` 的 `currentWindowMetrics` 换成 `DisplayMetrics` 获取全屏尺寸。
- 画面太卡：降低 `setLevel` 里的 `targetWidth` / `targetFps`；太高：在电脑端会话工具栏点「画质」切换档位（手机会收到 `subscribe.level`）。
- App 后台被系统杀掉：系统设置 → 应用 → Remote Fleet 被控端 → 电池 → 不限制；并在最近任务里锁定该 App。
