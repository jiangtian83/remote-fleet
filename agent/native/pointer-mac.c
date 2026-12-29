// Remote Fleet macOS 鼠标/文本助手
// 通过 stdin 接收命令（一行一条），用 CGWarpMouseCursorPosition 直接挪动光标，
// 规避 libnut.moveMouse 在较新 macOS 上 CGEventPost(kCGEventMouseMoved) 静默失效的问题。
//   M <x> <y>    移动光标到 (x, y)，回复 ok / err
//   P            查询当前光标位置，回复 "x y"
//   T <base64>   Unicode 文本（UTF-8 的 base64）注入，支持中文等非 ASCII 字符，回复 ok / err
//   Q            退出
#include <ApplicationServices/ApplicationServices.h>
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

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  static char line[16384];
  while (fgets(line, sizeof(line), stdin)) {
    char cmd = line[0];
    if (cmd == 'M' || cmd == 'm') {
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
