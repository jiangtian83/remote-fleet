// Remote Fleet macOS 被控守护浮窗：菜单栏图标 + 置顶浮动条（显示控制方 · 计时 · 立即断开）
// 编译：clang -fobjc-arc -framework Cocoa guard-mac.m -o guard-mac
// 用法：guard-mac "<控制方设备名>" <kickUrl> <parentPid>
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <signal.h>
#import <errno.h>

static NSString *gBase = @"";
static NSString *gKickUrl = @"";
static NSTextField *gLabel = nil;
static NSTimeInterval gStarted = 0;
static pid_t gParent = 0;
static NSPanel *gWin = nil;
static NSStatusItem *gStatusItem = nil;
static NSButton *gMinBtn = nil;
static BOOL gMini = NO;
static int gEscCount = 0;
static NSTimeInterval gEscLast = 0;

static void rfKick(void) {
  NSURL *url = [NSURL URLWithString:gKickUrl];
  if (url) {
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    req.HTTPBody = [@"{}" dataUsingEncoding:NSUTF8StringEncoding];
    req.timeoutInterval = 2.0;
    [[NSURLSession sharedSession] dataTaskWithRequest:req
        completionHandler:^(NSData *d, NSURLResponse *r, NSError *e) {}];
  }
  dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
}

@interface RFGuard : NSObject
@end
@implementation RFGuard
- (void)tick {
  if (gParent > 0 && kill(gParent, 0) != 0 && errno == ESRCH) {
    [NSApp terminate:nil];
    return;
  }
  long el = (long)([NSDate timeIntervalSinceReferenceDate] - gStarted);
  if (el < 0) el = 0;
  gLabel.stringValue = [NSString stringWithFormat:@"%@  ·  已连 %02ld:%02ld", gBase, el / 60, el % 60];
}
- (void)onKick {
  rfKick();
}
- (void)onMini {
  gMini = YES;
  [gWin orderOut:nil];
  gStatusItem.button.title = @"● RF 被控";
}
- (void)onExpand {
  if (!gMini) return;
  gMini = NO;
  [gWin orderFrontRegardless];
  gStatusItem.button.title = @"RF 被控中";
}
@end

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 4) return 2;
    gBase = [NSString stringWithUTF8String:argv[1]];
    gKickUrl = [NSString stringWithUTF8String:argv[2]];
    gParent = (pid_t)atoi(argv[3]);
    gStarted = [NSDate timeIntervalSinceReferenceDate];

    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    RFGuard *guard = [RFGuard new];

    NSStatusItem *item = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    gStatusItem = item;
    item.button.title = @"RF 被控中";
    item.button.target = guard;
    item.button.action = @selector(onExpand);

    NSRect frame = NSMakeRect(0, 0, 470, 62);
    NSPanel *win = [[NSPanel alloc] initWithContentRect:frame
        styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskNonactivatingPanel | NSWindowStyleMaskUtilityWindow)
        backing:NSBackingStoreBuffered defer:NO];
    win.title = @"Remote Fleet";
    win.level = NSScreenSaverWindowLevel;
    win.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
    win.hidesOnDeactivate = NO;
    win.releasedWhenClosed = NO;
    gWin = win;

    NSView *cv = win.contentView;
    cv.wantsLayer = YES;
    cv.layer.backgroundColor = [NSColor colorWithCalibratedRed:0.06 green:0.09 blue:0.16 alpha:0.97].CGColor;

    gLabel = [[NSTextField alloc] initWithFrame:NSMakeRect(14, 17, 272, 26)];
    gLabel.editable = NO;
    gLabel.bezeled = NO;
    gLabel.drawsBackground = NO;
    gLabel.selectable = NO;
    gLabel.textColor = [NSColor colorWithCalibratedRed:0.97 green:0.98 blue:0.99 alpha:1.0];
    gLabel.font = [NSFont boldSystemFontOfSize:13];
    [cv addSubview:gLabel];

    NSButton *minBtn = [[NSButton alloc] initWithFrame:NSMakeRect(290, 13, 54, 34)];
    minBtn.title = @"收起";
    minBtn.bezelStyle = NSBezelStyleRounded;
    minBtn.target = guard;
    minBtn.action = @selector(onMini);
    [cv addSubview:minBtn];
    gMinBtn = minBtn;

    NSButton *btn = [[NSButton alloc] initWithFrame:NSMakeRect(350, 13, 108, 34)];
    btn.title = @"立即断开";
    btn.bezelStyle = NSBezelStyleRounded;
    btn.target = guard;
    btn.action = @selector(onKick);
    [cv addSubview:btn];

    NSRect vis = [[NSScreen mainScreen] visibleFrame];
    [win setFrameOrigin:NSMakePoint(NSMaxX(vis) - frame.size.width - 16, NSMaxY(vis) - frame.size.height - 8)];
    [win orderFrontRegardless];

    [NSTimer scheduledTimerWithTimeInterval:0.4 target:guard selector:@selector(tick) userInfo:nil repeats:YES];

    // 本机连按 Esc×3 立即断开（需要「辅助功能」权限；未授权时按钮/控制台仍可断开）
    [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^(NSEvent *ev) {
      if (ev.keyCode != 53) return;
      NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
      if (now - gEscLast > 1.3) gEscCount = 0;
      gEscLast = now;
      gEscCount += 1;
      if (gEscCount >= 3) rfKick();
    }];

    [guard tick];
    [app run];
    return 0;
  }
}
