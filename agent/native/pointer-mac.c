// Remote Fleet macOS 鼠标/文本助手
// 通过 stdin 接收命令（一行一条），用 CGWarpMouseCursorPosition 直接挪动光标，
// 规避 libnut.moveMouse 在较新 macOS 上 CGEventPost(kCGEventMouseMoved) 静默失效的问题。
//   M <x> <y>        移动光标到 (x, y)，回复 ok / err
//   P                查询当前光标位置，回复 "x y"
//   T <base64>       Unicode 文本（UTF-8 的 base64）注入，支持中文等非 ASCII 字符，回复 ok / err
//   D <index> [x]    调起 Dock：把光标移到第 index 块显示器（主屏优先、其余按 x 排序）的
//                    Dock 所在边缘（底部/左侧/右侧由 com.apple.dock orientation 决定）；
//                    给了 x 则停在显示器内的 x 处（鼠标触边自动调 Dock 用），否则居中。
//                    回复 auto（自动隐藏的 Dock 已唤出）/ always（Dock 本来就是常驻显示）/ err
//   S left|right     模拟 Control+←/→（切桌面空间 / 全屏应用，需系统快捷键开启），回复 ok / err
//   N left|right     用 SkyLight 私有 API 直接切当前显示器的上一/下一个桌面空间（不依赖系统快捷键），
//                    回复 ok / single（只有 1 个空间）/ edge（已在最左/最右）/ err
//   K d|u|t <vk> <flags>  用 macOS 虚拟键码注入按键：d=按下 u=松开 t=点按；
//                    flags 位掩码 1=Shift 2=Ctrl 4=Alt 8=Cmd 16=Fn；回复 ok / err
//   F                查询当前前台焦点是否文本输入框（AX API），回复 text / other
//   Q                退出
#include <ApplicationServices/ApplicationServices.h>
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void moveCursor(double x, double y) {
  CGPoint p = CGPointMake(x, y);
  CGWarpMouseCursorPosition(p);
  // warp 之后立刻重新关联鼠标与光标，避免系统短暂冻结光标约 0.25s
  CGAssociateMouseAndMouseCursorPosition(true);

  // 补发一个移动事件，让被控端的 hover 状态 / 应用层收到 mousemove
  CGEventType type = kCGEventMouseMoved;
  CGMouseButton btn = kCGMouseButtonLeft;
  CGEventSourceStateID state = kCGEventSourceStateCombinedSessionState;
  if (CGEventSourceButtonState(state, kCGMouseButtonLeft)) {
    type = kCGEventLeftMouseDragged;
  } else if (CGEventSourceButtonState(state, kCGMouseButtonRight)) {
    type = kCGEventRightMouseDragged;
    btn = kCGMouseButtonRight;
  }
  CGEventRef ev = CGEventCreateMouseEvent(NULL, type, p, btn);
  if (ev) {
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
  }
}

static int b64val(int c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

// 解码 base64 到 out（容量足够），返回字节数
static size_t b64decode(const char *in, unsigned char *out) {
  size_t n = 0;
  unsigned int acc = 0;
  int bits = 0;
  for (const char *p = in; *p; p++) {
    if (*p == '=' || *p == '\r' || *p == '\n' || *p == ' ') continue;
    int v = b64val((unsigned char)*p);
    if (v < 0) continue;
    acc = (acc << 6) | (unsigned int)v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (unsigned char)((acc >> bits) & 0xFF);
    }
  }
  return n;
}

// 以 Unicode 字符串事件注入文本，不依赖输入法，中文可直接输入
// 注意：不能叫 typeText —— macOS 系统头文件里已有同名函数（typeText），会编译报 redefinition
static void rfTypeText(const unsigned char *bytes, size_t len) {
  if (len == 0) return;
  CFStringRef s = CFStringCreateWithBytes(kCFAllocatorDefault, bytes, (CFIndex)len, kCFStringEncodingUTF8, false);
  if (!s) return;
  CFIndex n = CFStringGetLength(s);
  UniChar *buf = (UniChar *)malloc(sizeof(UniChar) * (size_t)(n > 0 ? n : 1));
  if (buf) {
    if (n > 0) CFStringGetCharacters(s, CFRangeMake(0, n), buf);
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    CFIndex i = 0;
    while (i < n) {
      CFIndex chunk = n - i;
      if (chunk > 16) chunk = 16;
      CGEventRef down = CGEventCreateKeyboardEvent(src, 0, true);
      if (down) {
        CGEventKeyboardSetUnicodeString(down, (UniCharCount)chunk, buf + i);
        CGEventPost(kCGHIDEventTap, down);
        CFRelease(down);
      }
      CGEventRef up = CGEventCreateKeyboardEvent(src, 0, false);
      if (up) {
        CGEventKeyboardSetUnicodeString(up, (UniCharCount)chunk, buf + i);
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(up);
      }
      usleep(1200);
      i += chunk;
    }
    if (src) CFRelease(src);
    free(buf);
  }
  CFRelease(s);
}

// ---------- Dock 调起 / 桌面空间切换（peer-v30） ----------
// 显示器列表：主屏排第一，其余按 x 从左到右（与 JS 侧 Monitor.all() 的主屏优先顺序对应）
typedef struct { CGDirectDisplayID id; CGRect bounds; int main; } RfDisp;
static int rfDispCmp(const void *a, const void *b) {
  const RfDisp *x = (const RfDisp *)a;
  const RfDisp *y = (const RfDisp *)b;
  if (x->main != y->main) return y->main - x->main;
  if (x->bounds.origin.x < y->bounds.origin.x) return -1;
  if (x->bounds.origin.x > y->bounds.origin.x) return 1;
  if (x->bounds.origin.y < y->bounds.origin.y) return -1;
  if (x->bounds.origin.y > y->bounds.origin.y) return 1;
  return 0;
}
static void rfDisplayBounds(int index, CGRect *out) {
  CGDirectDisplayID ids[16];
  uint32_t count = 0;
  if (CGGetActiveDisplayList(16, ids, &count) != kCGErrorSuccess || count == 0) {
    *out = CGDisplayBounds(CGMainDisplayID());
    return;
  }
  RfDisp list[16];
  if (count > 16) count = 16;
  for (uint32_t i = 0; i < count; i++) {
    list[i].id = ids[i];
    list[i].bounds = CGDisplayBounds(ids[i]);
    list[i].main = CGDisplayIsMain(ids[i]) ? 1 : 0;
  }
  qsort(list, count, sizeof(RfDisp), rfDispCmp);
  if (index < 0) index = 0;
  if ((uint32_t)index >= count) index = 0;
  *out = list[index].bounds;
}
// Dock 所在边：0=底部（默认） 1=左侧 2=右侧
static int rfDockOrientation(void) {
  CFPropertyListRef v = CFPreferencesCopyAppValue(CFSTR("orientation"), CFSTR("com.apple.dock"));
  int r = 0;
  if (v) {
    if (CFGetTypeID(v) == CFStringGetTypeID()) {
      if (CFStringCompare((CFStringRef)v, CFSTR("left"), 0) == kCFCompareEqualTo) r = 1;
      else if (CFStringCompare((CFStringRef)v, CFSTR("right"), 0) == kCFCompareEqualTo) r = 2;
    }
    CFRelease(v);
  }
  return r;
}
// 用连续 HID 鼠标移动事件滑向边缘：CGWarpMouseCursorPosition 是「瞬移」，macOS 自动隐藏 Dock 的
// hot-edge 经常不认；连续的 kCGEventMouseMoved（kCGHIDEventTap）才会被 Dock 当作真手滑到边缘。
static void rfGlideMouse(double x0, double y0, double x1, double y1, int steps) {
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  for (int i = 1; i <= steps; i++) {
    double t = (double)i / (double)steps;
    CGPoint p = CGPointMake(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
    CGEventRef ev = CGEventCreateMouseEvent(src, kCGEventMouseMoved, p, kCGMouseButtonLeft);
    if (ev) { CGEventPost(kCGHIDEventTap, ev); CFRelease(ev); }
    usleep(11000);
  }
  if (src) CFRelease(src);
}
// 平移到 edge 点：先瞬移到离边 34px，再用连续鼠标移动事件滑到边缘并沿 Dock 轻微移动，
// 既能唤出自动隐藏的 Dock，也能让常驻 Dock 产生悬停放大 / 高亮反馈
static void rfShowDock(int index, int hasX, double localX) {
  CGRect b;
  rfDisplayBounds(index, &b);
  int orient = rfDockOrientation();
  double ex, ey, ix, iy, hx, hy;
  if (orient == 1) {
    ex = b.origin.x + 1; ey = b.origin.y + b.size.height / 2.0;
    ix = ex + 34; iy = ey;
    hx = ex; hy = ey - 36;
  } else if (orient == 2) {
    ex = b.origin.x + b.size.width - 1; ey = b.origin.y + b.size.height / 2.0;
    ix = ex - 34; iy = ey;
    hx = ex; hy = ey + 36;
  } else {
    double cx = hasX ? (b.origin.x + localX) : (b.origin.x + b.size.width / 2.0);
    double minX = b.origin.x + 2, maxX = b.origin.x + b.size.width - 3;
    if (cx < minX) cx = minX;
    if (cx > maxX) cx = maxX;
    ex = cx; ey = b.origin.y + b.size.height - 1;
    ix = cx; iy = ey - 34;
    hx = cx + 36; hy = ey;
    if (hx > maxX) hx = cx - 36;
  }
  moveCursor(ix, iy); usleep(22000);
  rfGlideMouse(ix, iy, ex, ey, 16);
  moveCursor(ex, ey); usleep(24000);
  rfGlideMouse(ex, ey, hx, hy, 6);
  rfGlideMouse(hx, hy, ex, ey, 6);
  moveCursor(ex, ey);
}
// 切换桌面空间：Control + 左/右方向键（系统「调度中心 → 切换到左边/右边一个空间」默认快捷键）
static void rfSwitchSpace(int right) {
  CGKeyCode key = right ? 124 : 123;
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  if (!src) return;
  CGEventRef down = CGEventCreateKeyboardEvent(src, key, true);
  if (down) {
    CGEventSetFlags(down, kCGEventFlagMaskControl);
    CGEventPost(kCGHIDEventTap, down);
    CFRelease(down);
  }
  usleep(26000);
  CGEventRef up = CGEventCreateKeyboardEvent(src, key, false);
  if (up) {
    CGEventSetFlags(up, kCGEventFlagMaskControl);
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(up);
  }
  CFRelease(src);
}
// Dock 是否「自动隐藏」（读 com.apple.dock 的 autohide）；0=常驻显示
static int rfDockAutoHide(void) {
  CFPropertyListRef v = CFPreferencesCopyAppValue(CFSTR("autohide"), CFSTR("com.apple.dock"));
  int r = 0;
  if (v) {
    if (CFGetTypeID(v) == CFBooleanGetTypeID()) r = CFBooleanGetValue((CFBooleanRef)v) ? 1 : 0;
    CFRelease(v);
  }
  return r;
}
// ---------- 直接用 SkyLight 私有 API 切换桌面空间（不依赖系统快捷键是否开启） ----------
// 返回：1=已切换 0=这台显示器只有 1 个空间 -2=已在最左/最右没有可切的 -1=失败（回退键盘方式）
static int rfSwitchSpaceApi(int right) {
  void *sl = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY);
  if (!sl) return -1;
  typedef int (*rf_main_conn_t)(void);
  typedef CFArrayRef (*rf_copy_spaces_t)(int);
  // CGS/SLSManagedDisplaySetCurrentSpace 实际返回 void（没有错误码可看），切完要重新读一次当前空间确认
  typedef void (*rf_set_space_t)(int, CFStringRef, uint64_t);
  // 符号名在不同 macOS 版本里可能是 SLS*（SkyLight 新前缀）也可能是 CGS*（老前缀），两种都试
  rf_main_conn_t cgsMain = (rf_main_conn_t)(dlsym(sl, "SLSMainConnectionID") ? dlsym(sl, "SLSMainConnectionID") : dlsym(sl, "CGSMainConnectionID"));
  rf_copy_spaces_t cgsCopy = (rf_copy_spaces_t)(dlsym(sl, "SLSCopyManagedDisplaySpaces") ? dlsym(sl, "SLSCopyManagedDisplaySpaces") : dlsym(sl, "CGSCopyManagedDisplaySpaces"));
  rf_set_space_t cgsSet = (rf_set_space_t)(dlsym(sl, "SLSManagedDisplaySetCurrentSpace") ? dlsym(sl, "SLSManagedDisplaySetCurrentSpace") : dlsym(sl, "CGSManagedDisplaySetCurrentSpace"));
  if (!cgsMain || !cgsCopy || !cgsSet) { dlclose(sl); return -1; }
  int cid = cgsMain();
  CFArrayRef displays = cgsCopy(cid);
  if (!displays) { dlclose(sl); return -1; }
  int result = -1;
  // 取鼠标所在显示器（取不到就按主屏处理）
  CGDirectDisplayID curDid = CGMainDisplayID();
  CGEventRef ev = CGEventCreate(NULL);
  if (ev) {
    CGPoint pt = CGEventGetLocation(ev);
    CGDirectDisplayID did = 0; uint32_t n = 0;
    if (CGGetDisplaysWithPoint(pt, 1, &did, &n) == kCGErrorSuccess && n > 0) curDid = did;
    CFRelease(ev);
  }
  char uuidBuf[128] = {0};
  CFUUIDRef uuid = CGDisplayCreateUUIDFromDisplayID(curDid);
  if (uuid) {
    CFStringRef us = CFUUIDCreateString(NULL, uuid);
    if (us) { CFStringGetCString(us, uuidBuf, sizeof(uuidBuf), kCFStringEncodingUTF8); CFRelease(us); }
    CFRelease(uuid);
  }
  CFIndex nd = CFArrayGetCount(displays);
  for (CFIndex i = 0; i < nd; i++) {
    CFDictionaryRef d = (CFDictionaryRef)CFArrayGetValueAtIndex(displays, i);
    if (!d || CFGetTypeID(d) != CFDictionaryGetTypeID()) continue;
    CFStringRef ident = (CFStringRef)CFDictionaryGetValue(d, CFSTR("Display Identifier"));
    char identBuf[128] = {0};
    if (ident && CFGetTypeID(ident) == CFStringGetTypeID()) CFStringGetCString(ident, identBuf, sizeof(identBuf), kCFStringEncodingUTF8);
    int match = (uuidBuf[0] && strcmp(identBuf, uuidBuf) == 0);
    if (!match && curDid == CGMainDisplayID() && strcmp(identBuf, "Main") == 0) match = 1;
    if (!match && nd == 1) match = 1;
    if (!match) continue;
    CFArrayRef spaces = (CFArrayRef)CFDictionaryGetValue(d, CFSTR("Spaces"));
    CFDictionaryRef cur = (CFDictionaryRef)CFDictionaryGetValue(d, CFSTR("Current Space"));
    if (!spaces || CFGetTypeID(spaces) != CFArrayGetTypeID() || !cur) { result = -1; break; }
    CFNumberRef curNum = (CFNumberRef)CFDictionaryGetValue(cur, CFSTR("id64"));
    int64_t curId = 0;
    if (!curNum || !CFNumberGetValue(curNum, kCFNumberSInt64Type, &curId)) { result = -1; break; }
    CFIndex ns = CFArrayGetCount(spaces), curIdx = -1;
    for (CFIndex j = 0; j < ns; j++) {
      CFDictionaryRef sp = (CFDictionaryRef)CFArrayGetValueAtIndex(spaces, j);
      CFNumberRef sidRef = sp ? (CFNumberRef)CFDictionaryGetValue(sp, CFSTR("id64")) : NULL;
      int64_t sid = 0;
      if (sidRef && CFNumberGetValue(sidRef, kCFNumberSInt64Type, &sid) && sid == curId) { curIdx = j; break; }
    }
    if (curIdx < 0) { result = -1; break; }
    if (ns <= 1) { result = 0; break; }
    CFIndex tgt = curIdx + (right ? 1 : -1);
    if (tgt < 0 || tgt >= ns) { result = -2; break; }
    CFDictionaryRef tsp = (CFDictionaryRef)CFArrayGetValueAtIndex(spaces, tgt);
    CFNumberRef tidRef = tsp ? (CFNumberRef)CFDictionaryGetValue(tsp, CFSTR("id64")) : NULL;
    int64_t tid = 0;
    if (!tidRef || !CFNumberGetValue(tidRef, kCFNumberSInt64Type, &tid)) { result = -1; break; }
    int called = 0;
    if (uuidBuf[0]) {
      CFStringRef us2 = CFStringCreateWithCString(NULL, uuidBuf, kCFStringEncodingUTF8);
      if (us2) { cgsSet(cid, us2, (uint64_t)tid); called = 1; CFRelease(us2); }
    }
    if (!called && ident) { cgsSet(cid, ident, (uint64_t)tid); called = 1; }
    result = -1;
    if (called) {
      // 读回当前空间 id，确认真的切到了目标空间（前两次没变就等一会再读）
      for (int attempt = 0; attempt < 3 && result != 1; attempt++) {
        if (attempt) usleep(90000);
        CFArrayRef now = cgsCopy(cid);
        if (!now) break;
        CFIndex n2 = CFArrayGetCount(now);
        for (CFIndex k = 0; k < n2; k++) {
          CFDictionaryRef d2 = (CFDictionaryRef)CFArrayGetValueAtIndex(now, k);
          if (!d2 || CFGetTypeID(d2) != CFDictionaryGetTypeID()) continue;
          CFStringRef id2 = (CFStringRef)CFDictionaryGetValue(d2, CFSTR("Display Identifier"));
          if (!id2 || CFGetTypeID(id2) != CFStringGetTypeID()) continue;
          char b2[128] = {0};
          CFStringGetCString(id2, b2, sizeof(b2), kCFStringEncodingUTF8);
          int same = (uuidBuf[0] && strcmp(b2, uuidBuf) == 0) || (ident && CFEqual(id2, ident));
          if (!same) continue;
          CFDictionaryRef cur2 = (CFDictionaryRef)CFDictionaryGetValue(d2, CFSTR("Current Space"));
          CFNumberRef cn2 = cur2 ? (CFNumberRef)CFDictionaryGetValue(cur2, CFSTR("id64")) : NULL;
          int64_t nowId = 0;
          if (cn2 && CFNumberGetValue(cn2, kCFNumberSInt64Type, &nowId) && nowId == tid) result = 1;
          break;
        }
        CFRelease(now);
      }
    }
    break;
  }
  CFRelease(displays);
  dlclose(sl);
  return result;
}
// ---------- 原始虚拟键码注入（nut-js 的键盘注入在部分 macOS 版本上无效，改由本助手直接 CGEventPost） ----------
static void rfPostKey(int down, int vk, int flags) {
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  if (!src) return;
  CGEventRef ev = CGEventCreateKeyboardEvent(src, (CGKeyCode)vk, down ? true : false);
  if (ev) {
    CGEventFlags f = 0;
    if (flags & 1) f |= kCGEventFlagMaskShift;
    if (flags & 2) f |= kCGEventFlagMaskControl;
    if (flags & 4) f |= kCGEventFlagMaskAlternate;
    if (flags & 8) f |= kCGEventFlagMaskCommand;
    if (flags & 16) f |= kCGEventFlagMaskSecondaryFn;
    CGEventSetFlags(ev, f);
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
  }
  CFRelease(src);
}
// ---------- 焦点是否文本输入框（手机端决定要不要自动弹软键盘） ----------
static int rfFocusedIsText(void) {
  int isText = 0;
  AXUIElementRef sys = AXUIElementCreateSystemWide();
  if (!sys) return 0;
  AXUIElementSetMessagingTimeout(sys, 0.6f);
  CFTypeRef appRef = NULL;
  if (AXUIElementCopyAttributeValue(sys, kAXFocusedApplicationAttribute, &appRef) == kAXErrorSuccess && appRef && CFGetTypeID(appRef) == AXUIElementGetTypeID()) {
    // Chromium / Electron 默认不构建无障碍树：像 VoiceOver 一样先请求打开，否则拿到的焦点元素只是整块网页区域
    AXUIElementSetAttributeValue((AXUIElementRef)appRef, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
    AXUIElementSetAttributeValue((AXUIElementRef)appRef, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
  }
  CFTypeRef el = NULL;
  AXError err = AXUIElementCopyAttributeValue(sys, kAXFocusedUIElementAttribute, &el);
  if ((err != kAXErrorSuccess || !el) && appRef && CFGetTypeID(appRef) == AXUIElementGetTypeID()) {
    err = AXUIElementCopyAttributeValue((AXUIElementRef)appRef, kAXFocusedUIElementAttribute, &el);
  }
  if (el) {
    if (CFGetTypeID(el) == AXUIElementGetTypeID()) {
      CFTypeRef role = NULL;
      if (AXUIElementCopyAttributeValue((AXUIElementRef)el, kAXRoleAttribute, &role) == kAXErrorSuccess && role && CFGetTypeID(role) == CFStringGetTypeID()) {
        char buf[64] = {0};
        CFStringGetCString((CFStringRef)role, buf, sizeof(buf), kCFStringEncodingUTF8);
        if (strcmp(buf, "AXTextField") == 0 || strcmp(buf, "AXTextArea") == 0 || strcmp(buf, "AXSearchField") == 0 || strcmp(buf, "AXComboBox") == 0) {
          Boolean settable = false;
          if (AXUIElementIsAttributeSettable((AXUIElementRef)el, kAXValueAttribute, &settable) == kAXErrorSuccess) isText = settable ? 1 : 0;
          else isText = 1;
        } else if (strcmp(buf, "AXWebArea") == 0 || strcmp(buf, "AXGroup") == 0 || strcmp(buf, "AXScrollArea") == 0) {
          // 部分内嵌网页控件只暴露 AXGroup：同时可写 AXValue 与 AXSelectedTextRange 才算输入框
          Boolean valSet = false, selSet = false;
          if (AXUIElementIsAttributeSettable((AXUIElementRef)el, kAXValueAttribute, &valSet) == kAXErrorSuccess && valSet &&
              AXUIElementIsAttributeSettable((AXUIElementRef)el, CFSTR("AXSelectedTextRange"), &selSet) == kAXErrorSuccess && selSet) isText = 1;
        }
        CFRelease(role);
      }
    }
    CFRelease(el);
  }
  if (appRef) CFRelease(appRef);
  CFRelease(sys);
  return isText;
}

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  static char line[16384];
  while (fgets(line, sizeof(line), stdin)) {
    char cmd = line[0];
    if (cmd == 'D' || cmd == 'd') {
      int idx = 0;
      double x = 0;
      int n = sscanf(line + 1, "%d %lf", &idx, &x);
      if (n >= 1) {
        int autoHide = rfDockAutoHide();
        rfShowDock(idx, n >= 2, x);
        puts(autoHide ? "auto" : "always");
      } else {
        puts("err");
      }
    } else if (cmd == 'S' || cmd == 's') {
      if (strstr(line + 1, "left")) { rfSwitchSpace(0); puts("ok"); }
      else if (strstr(line + 1, "right")) { rfSwitchSpace(1); puts("ok"); }
      else puts("err");
    } else if (cmd == 'N' || cmd == 'n') {
      int right = strstr(line + 1, "right") ? 1 : 0;
      int r = rfSwitchSpaceApi(right);
      if (r == 1) puts("ok");
      else if (r == 0) puts("single");
      else if (r == -2) puts("edge");
      else puts("err");
    } else if (cmd == 'K' || cmd == 'k') {
      char dir[16] = {0};
      int vk = -1, flags = 0;
      int n = sscanf(line + 1, "%15s %d %d", dir, &vk, &flags);
      if (n >= 2 && vk >= 0 && vk < 128) {
        if (dir[0] == 'd') { rfPostKey(1, vk, flags); puts("ok"); }
        else if (dir[0] == 'u') { rfPostKey(0, vk, flags); puts("ok"); }
        else if (dir[0] == 't') { rfPostKey(1, vk, flags); usleep(15000); rfPostKey(0, vk, flags); puts("ok"); }
        else puts("err");
      } else {
        puts("err");
      }
    } else if (cmd == 'F' || cmd == 'f') {
      puts(rfFocusedIsText() ? "text" : "other");
    } else if (cmd == 'M' || cmd == 'm') {
      double x = 0, y = 0;
      if (sscanf(line + 1, "%lf %lf", &x, &y) == 2) {
        moveCursor(x, y);
        puts("ok");
      } else {
        puts("err");
      }
    } else if (cmd == 'P' || cmd == 'p') {
      CGEventRef e = CGEventCreate(NULL);
      CGPoint cur = CGEventGetLocation(e);
      CFRelease(e);
      printf("%.0f %.0f\n", cur.x, cur.y);
    } else if (cmd == 'T' || cmd == 't') {
      char *payload = line + 1;
      while (*payload == ' ') payload++;
      size_t plen = strlen(payload);
      while (plen > 0 && (payload[plen - 1] == '\n' || payload[plen - 1] == '\r')) payload[--plen] = 0;
      unsigned char *decoded = (unsigned char *)malloc(plen * 3 / 4 + 8);
      if (!decoded) { puts("err"); continue; }
      size_t dlen = b64decode(payload, decoded);
      rfTypeText(decoded, dlen);
      free(decoded);
      puts("ok");
    } else if (cmd == 'Q' || cmd == 'q') {
      break;
    }
  }
  return 0;
}
