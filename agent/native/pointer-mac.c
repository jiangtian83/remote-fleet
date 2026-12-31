// Remote Fleet macOS 鼠标/文本助手
// 通过 stdin 接收命令（一行一条），用 CGWarpMouseCursorPosition 直接挪动光标，
// 规避 libnut.moveMouse 在较新 macOS 上 CGEventPost(kCGEventMouseMoved) 静默失效的问题。
//   M <x> <y>        移动光标到 (x, y)，回复 ok / err
//   P                查询当前光标位置，回复 "x y"
//   T <base64>       Unicode 文本（UTF-8 的 base64）注入，支持中文等非 ASCII 字符，回复 ok / err
//   D <index> [x]    调起 Dock：把光标移到第 index 块显示器（主屏优先、其余按 x 排序）的
//                    Dock 所在边缘（底部/左侧/右侧由 com.apple.dock orientation 决定）；
//                    给了 x 则停在显示器内的 x 处（鼠标触边自动调 Dock 用），否则居中。
//                    回复 ok / err
//   S left|right     像 Mac 触控板三指左右滑一样切换桌面空间/全屏应用（Ctrl+←/→），回复 ok / err
//   Q                退出
#include <ApplicationServices/ApplicationServices.h>
#include <CoreFoundation/CoreFoundation.h>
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
static void typeText(const unsigned char *bytes, size_t len) {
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
// 平移到 edge 点的过程：先从离边 8px 移进去，再触边并轻微抖动一下，确保自动隐藏的 Dock 被唤出
static void rfShowDock(int index, int hasX, double localX) {
  CGRect b;
  rfDisplayBounds(index, &b);
  int orient = rfDockOrientation();
  double ex, ey, ix, iy;
  if (orient == 1) {
    ex = b.origin.x + 1; ey = b.origin.y + b.size.height / 2.0;
    ix = ex + 8;
    iy = ey;
    moveCursor(ix, iy); usleep(18000);
    moveCursor(ex, ey); usleep(28000);
    moveCursor(ex + 1, ey); usleep(12000);
    moveCursor(ex, ey);
  } else if (orient == 2) {
    ex = b.origin.x + b.size.width - 1; ey = b.origin.y + b.size.height / 2.0;
    ix = ex - 8;
    iy = ey;
    moveCursor(ix, iy); usleep(18000);
    moveCursor(ex, ey); usleep(28000);
    moveCursor(ex - 1, ey); usleep(12000);
    moveCursor(ex, ey);
  } else {
    double cx = hasX ? (b.origin.x + localX) : (b.origin.x + b.size.width / 2.0);
    double minX = b.origin.x + 2, maxX = b.origin.x + b.size.width - 3;
    if (cx < minX) cx = minX;
    if (cx > maxX) cx = maxX;
    ex = cx; ey = b.origin.y + b.size.height - 1;
    ix = cx;
    iy = ey - 8;
    moveCursor(ix, iy); usleep(18000);
    moveCursor(ex, ey); usleep(28000);
    moveCursor(ex, ey - 1); usleep(12000);
    moveCursor(ex, ey);
  }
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
        rfShowDock(idx, n >= 2, x);
        puts("ok");
      } else {
        puts("err");
      }
    } else if (cmd == 'S' || cmd == 's') {
      if (strstr(line + 1, "left")) { rfSwitchSpace(0); puts("ok"); }
      else if (strstr(line + 1, "right")) { rfSwitchSpace(1); puts("ok"); }
      else puts("err");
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
      typeText(decoded, dlen);
      free(decoded);
      puts("ok");
    } else if (cmd == 'Q' || cmd == 'q') {
      break;
    }
  }
  return 0;
}
