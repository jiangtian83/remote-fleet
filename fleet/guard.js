// 被控端「可见、可断」浮层：接管期间在本机物理屏幕显示置顶提示条 + 立即断开按钮 + Esc×3 热键。
// Windows: 常驻 PowerShell/WinForms 置顶窗体（含托盘图标）；macOS: 编译原生 Cocoa 助手（菜单栏图标 + 置顶浮窗）；
// 其它：退化为日志提示，核心的 console 横幅与 /api/control/kick 仍然有效。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAC_SRC = path.join(__dirname, '..', 'agent', 'native', 'guard-mac.m');

// ---------- Windows PowerShell 置顶守护窗体（脚本内仅 ASCII，中文通过 base64 环境变量传入） ----------
export const WIN_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class RFHotkey {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}
"@
function Dec([string]$s) { return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }
$base = Dec $env:RF_GUARD_LABEL
$btnText = Dec $env:RF_GUARD_BTN
$tipText = Dec $env:RF_GUARD_TIP
$minText = Dec $env:RF_GUARD_MIN
$miniTip = Dec $env:RF_GUARD_MINI
$kickUrl = $env:RF_GUARD_KICK
$parentPid = [int]$env:RF_GUARD_PID

$form = New-Object Windows.Forms.Form
$form.Text = $tipText
$form.TopMost = $true
$form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::FixedToolWindow
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.ShowInTaskbar = $true
$form.StartPosition = 'Manual'
$form.ClientSize = New-Object Drawing.Size(600, 64)
$form.BackColor = [Drawing.Color]::FromArgb(15, 23, 42)

$lbl = New-Object Windows.Forms.Label
$lbl.Location = New-Object Drawing.Point(14, 8)
$lbl.Size = New-Object Drawing.Size(398, 48)
$lbl.TextAlign = [Drawing.ContentAlignment]::MiddleLeft
$lbl.ForeColor = [Drawing.Color]::FromArgb(248, 250, 252)
$lbl.Font = New-Object Drawing.Font('Microsoft YaHei UI', 11, [Drawing.FontStyle]::Bold)
$lbl.Text = $base

$btnMin = New-Object Windows.Forms.Button
$btnMin.Location = New-Object Drawing.Point(418, 15)
$btnMin.Size = New-Object Drawing.Size(44, 34)
$btnMin.Text = $minText
$btnMin.FlatStyle = [Windows.Forms.FlatStyle]::Flat
$btnMin.FlatAppearance.BorderSize = 0
$btnMin.BackColor = [Drawing.Color]::FromArgb(51, 65, 85)
$btnMin.ForeColor = [Drawing.Color]::White
$btnMin.Font = New-Object Drawing.Font('Microsoft YaHei UI', 9, [Drawing.FontStyle]::Bold)

$btn = New-Object Windows.Forms.Button
$btn.Location = New-Object Drawing.Point(468, 15)
$btn.Size = New-Object Drawing.Size(118, 34)
$btn.Text = $btnText
$btn.FlatStyle = [Windows.Forms.FlatStyle]::Flat
$btn.FlatAppearance.BorderSize = 0
$btn.BackColor = [Drawing.Color]::FromArgb(220, 38, 38)
$btn.ForeColor = [Drawing.Color]::White
$btn.Font = New-Object Drawing.Font('Microsoft YaHei UI', 10, [Drawing.FontStyle]::Bold)

$mini = New-Object Windows.Forms.Label
$mini.Location = New-Object Drawing.Point(2, 2)
$mini.Size = New-Object Drawing.Size(50, 50)
$mini.Text = 'RF'
$mini.TextAlign = [Drawing.ContentAlignment]::MiddleCenter
$mini.BackColor = [Drawing.Color]::FromArgb(15, 23, 42)
$mini.ForeColor = [Drawing.Color]::White
$mini.Font = New-Object Drawing.Font('Microsoft YaHei UI', 13, [Drawing.FontStyle]::Bold)
$mini.Cursor = [Windows.Forms.Cursors]::Hand
$mini.Visible = $false

$form.Controls.Add($lbl)
$form.Controls.Add($btnMin)
$form.Controls.Add($btn)
$form.Controls.Add($mini)

$area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Left = $area.Right - $form.Width - 16
$form.Top = $area.Top + 12

$tip = New-Object Windows.Forms.ToolTip
$tip.SetToolTip($btnMin, $miniTip)
$tip.SetToolTip($mini, ($base + ' · ' + $miniTip))

$icon = New-Object Windows.Forms.NotifyIcon
$icon.Icon = [Drawing.SystemIcons]::Shield
$icon.Text = $tipText
$icon.Visible = $true

$script:isMini = $false
$script:lastSec = -1

function Set-Round($ctrl, [int]$w, [int]$h, [int]$r) {
  $gp = New-Object Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $gp.AddArc(0, 0, $d, $d, 180, 90)
  $gp.AddArc(($w - $d), 0, $d, $d, 270, 90)
  $gp.AddArc(($w - $d), ($h - $d), $d, $d, 0, 90)
  $gp.AddArc(0, ($h - $d), $d, $d, 90, 90)
  $gp.CloseFigure()
  $ctrl.Region = New-Object Drawing.Region($gp)
}

function Show-Mini {
  if ($script:isMini) { return }
  $script:isMini = $true
  $lbl.Visible = $false
  $btn.Visible = $false
  $btnMin.Visible = $false
  $form.Region = $null
  $form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::None
  $form.ShowInTaskbar = $false
  $form.BackColor = [Drawing.Color]::FromArgb(220, 38, 38)
  $form.ClientSize = New-Object Drawing.Size(54, 54)
  Set-Round $form 54 54 12
  $mini.Visible = $true
  Set-Round $mini 50 50 11
  $form.Left = $area.Right - $form.Width - 16
  $form.Top = $area.Top + 12
}

function Show-Expanded {
  if (-not $script:isMini) { return }
  $script:isMini = $false
  $form.Region = $null
  $form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::FixedToolWindow
  $form.ShowInTaskbar = $true
  $form.BackColor = [Drawing.Color]::FromArgb(15, 23, 42)
  $form.ClientSize = New-Object Drawing.Size(600, 64)
  $mini.Visible = $false
  $lbl.Visible = $true
  $btn.Visible = $true
  $btnMin.Visible = $true
  $form.Left = $area.Right - $form.Width - 16
  $form.Top = $area.Top + 12
  $form.Activate()
}

$btnMin.Add_Click({ Show-Mini })
$mini.Add_Click({ Show-Expanded })
$icon.Add_Click({ if ($script:isMini) { Show-Expanded } else { Show-Mini } })

function Invoke-Kick {
  try {
    $body = [Text.Encoding]::UTF8.GetBytes('{}')
    $req = [Net.HttpWebRequest]::Create($kickUrl)
    $req.Method = 'POST'
    $req.ContentType = 'application/json'
    $req.Timeout = 2000
    $req.ContentLength = $body.Length
    $st = $req.GetRequestStream(); $st.Write($body, 0, $body.Length); $st.Close()
    $req.GetResponse().Close()
  } catch {}
  $icon.Visible = $false
  [Windows.Forms.Application]::Exit()
}

$btn.Add_Click({ Invoke-Kick })

$script:escCount = 0
$script:escLast = 0
$script:prevEsc = $false
$started = Get-Date
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({
  if (-not (Get-Process -Id $parentPid -ErrorAction SilentlyContinue)) {
    $icon.Visible = $false
    [Windows.Forms.Application]::Exit()
    return
  }
  $el = [int]((Get-Date) - $started).TotalSeconds
  if ($el -lt 0) { $el = 0 }
  $mm = [int][Math]::Floor($el / 60)
  $ss = $el % 60
  if ($script:isMini) {
    if ($ss -ne $script:lastSec) {
      $script:lastSec = $ss
      $clock = ('{0:00}:{1:00}' -f $mm, $ss)
      $icon.Text = ($tipText + ' ' + $clock)
      $tip.SetToolTip($mini, ($base + ' · ' + $clock + ' · ' + $miniTip))
    }
  } else {
    $lbl.Text = ('{0}  .  {1:00}:{2:00}' -f $base, $mm, $ss)
  }
  $down = (([RFHotkey]::GetAsyncKeyState(0x1B)) -band 0x8000) -ne 0
  if ($down -and (-not $script:prevEsc)) {
    $now = [DateTime]::UtcNow.Ticks / 10000
    if (($now - $script:escLast) -gt 1300) { $script:escCount = 0 }
    $script:escLast = $now
    $script:escCount = $script:escCount + 1
    if ($script:escCount -ge 3) { Invoke-Kick }
  }
  $script:prevEsc = $down
})
$timer.Start()
$form.Show()
$form.Activate()
[void][Windows.Forms.Application]::Run($form)
$timer.Stop()
$icon.Visible = $false
$icon.Dispose()
`;

// ---------- macOS 原生助手：首次使用时编译 ----------
function ensureMacGuard(log) {
  const bin = path.join(path.dirname(MAC_SRC), 'guard-mac');
  try {
    if (fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(MAC_SRC).mtimeMs) return bin;
  } catch {}
  try {
    const out = spawnSync('clang', ['-fobjc-arc', '-framework', 'Cocoa', MAC_SRC, '-o', bin], { encoding: 'utf8', timeout: 60000 });
    if (out.status === 0 && fs.existsSync(bin)) return bin;
    log('guard-mac 编译失败（将不显示置顶浮窗）: ' + String(out.stderr || out.error?.message || '').slice(0, 160));
  } catch (err) {
    log('guard-mac 编译异常: ' + err.message);
  }
  return null;
}

export function createGuard({ log = () => {} } = {}) {
  let child = null;
  let active = false;

  function stop() {
    active = false;
    const c = child;
    child = null;
    if (!c) return;
    try { c.kill(); } catch {}
  }

  function start({ controllerName, kickUrl, parentPid }) {
    stop();
    const base = `${controllerName || '远程设备'} 正在控制本机`;
    active = true;
    const platform = process.platform;
    try {
      if (platform === 'win32') {
        const env = {
          ...process.env,
          RF_GUARD_LABEL: Buffer.from(base, 'utf8').toString('base64'),
          RF_GUARD_BTN: Buffer.from('立即断开', 'utf8').toString('base64'),
          RF_GUARD_TIP: Buffer.from('Remote Fleet 被控中（连按 Esc×3 可立即断开）', 'utf8').toString('base64'),
          RF_GUARD_MIN: Buffer.from('收起', 'utf8').toString('base64'),
          RF_GUARD_MINI: Buffer.from('点击展开 · 被控中', 'utf8').toString('base64'),
          RF_GUARD_KICK: kickUrl,
          RF_GUARD_PID: String(parentPid || process.pid)
        };
        const enc = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
        // 注意：不能用 -WindowStyle Hidden —— 那会让 WinForms 置顶窗体也被系统隐藏；用 CREATE_NO_WINDOW 隐藏控制台即可
        child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', enc], {
          windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env
        });
        const c = child;
        let errBuf = '';
        c.stderr.setEncoding('utf8');
        c.stderr.on('data', d => { errBuf += d; if (errBuf.length > 4000) errBuf = errBuf.slice(-2000); });
        c.on('error', err => log('置顶浮窗启动失败: ' + err.message));
        c.on('exit', code => {
          if (child === c) child = null;
          if (code && errBuf.trim()) log('置顶浮窗异常退出(' + code + '): ' + errBuf.trim().slice(0, 600));
        });
        return true;
      }
      if (platform === 'darwin') {
        const bin = ensureMacGuard(log);
        if (bin) {
          child = spawn(bin, [base, kickUrl, String(parentPid || process.pid)], { stdio: 'ignore' });
          child.on('error', () => {});
          return true;
        }
        return false;
      }
      if (platform === 'linux') {
        // 尽力而为：发一条桌面通知（无按钮），控制台横幅与 Esc/接口断开仍然有效
        try { spawn('notify-send', ['Remote Fleet', base], { stdio: 'ignore' }).unref(); } catch {}
        return false;
      }
    } catch (err) {
      log('置顶浮窗异常: ' + err.message);
      return false;
    }
    return false;
  }

  return { start, stop, get active() { return active; } };
}

