/**
 * [INPUT]: macOS AppKit (NSApplication, NSView, NSWindow, NSScreen, NSMenuItem, NSWorkspace), QuartzCore (CACurrentMediaTime), and Objective-C runtime (objc/runtime.h, objc/message.h).
 * [OUTPUT]: Hardened V2 Objective-C +load compatibility shim (and explicit C symbol sip_macos_install_ventura_compat) restoring macOS 14 Sonoma AppKit/QuartzCore selectors on macOS 13 Ventura: -[NSView displayLinkWithTarget:selector:], -[NSWindow displayLinkWithTarget:selector:], occlusion-aware zero-background-wakeup CADisplayLink polyfill with weak target safety and exponential-backoff sleep/wake recovery, NSMenuItem sectionHeader/badge shims, and -[NSApplication activate].
 * [POS]: Zero-overhead runtime polyfill compiled into libsip_macos_cookies.a; completely inert on macOS 14+ where native selectors already exist.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/message.h>
#import <objc/runtime.h>

typedef struct {
    float minimum;
    float maximum;
    float preferred;
} SipCAFrameRateRange;

@interface SipVenturaDisplayLink : NSObject {
    __weak id _target;
    SEL _selector;
    __weak NSView *_hostView;
    __weak NSWindow *_hostWindow;
    __weak NSScreen *_boundScreen;
    id _innerScreenLink;
    NSTimer *_watchdogTimer;
    NSMutableSet<NSRunLoopMode> *_registeredModes;
    BOOL _paused;
    BOOL _invalidated;
    SipCAFrameRateRange _frameRateRange;
    CFTimeInterval _lastHardwareTickTime;
    CFTimeInterval _lastFallbackTimestamp;
    CFTimeInterval _lastRebuildAttemptTime;
    NSUInteger _consecutiveRebuilds;
}
- (instancetype)initWithView:(NSView *)view
                      window:(NSWindow *)window
                      target:(id)target
                    selector:(SEL)sel;
@end

@implementation SipVenturaDisplayLink

- (instancetype)initWithView:(NSView *)view
                      window:(NSWindow *)window
                      target:(id)target
                    selector:(SEL)sel {
    self = [super init];
    if (self) {
        _hostView = view;
        _hostWindow = window ?: [view window];
        _target = target;
        _selector = sel;
        _paused = NO;
        _invalidated = NO;
        _registeredModes = [NSMutableSet set];
        _frameRateRange = (SipCAFrameRateRange){0.0f, 0.0f, 0.0f};
        CFTimeInterval now = CACurrentMediaTime();
        _lastHardwareTickTime = now;
        _lastFallbackTimestamp = now;
        _lastRebuildAttemptTime = 0.0;
        _consecutiveRebuilds = 0;

        [self _sipCreateInnerScreenLink:[self _sipResolveScreen]];
        [self _sipRegisterObservers];
    }
    return self;
}

- (double)_sipTargetHz {
    if (_frameRateRange.preferred >= 15.0f && _frameRateRange.preferred <= 240.0f) {
        return (double)_frameRateRange.preferred;
    }
    return 60.0;
}

- (NSWindow *)_sipResolveWindow {
    NSView *v = _hostView;
    NSWindow *win = v ? [v window] : nil;
    if (win) {
        _hostWindow = win;
        return win;
    }
    return _hostWindow;
}

- (BOOL)_sipIsWindowVisible {
    NSWindow *win = [self _sipResolveWindow];
    if (!win) {
        return [NSApp isActive];
    }
    if ([win isMiniaturized] || ![win isVisible]) {
        return NO;
    }
    return ([win occlusionState] & NSWindowOcclusionStateVisible) != 0;
}

- (NSScreen *)_sipResolveScreen {
    NSWindow *win = [self _sipResolveWindow];
    return [win screen] ?: [NSScreen mainScreen] ?: [[NSScreen screens] firstObject];
}

- (void)_sipCreateInnerScreenLink:(NSScreen *)screen {
    if (_innerScreenLink) {
        if ([_innerScreenLink respondsToSelector:@selector(invalidate)]) {
            void (*fn)(id, SEL) = (void (*)(id, SEL))objc_msgSend;
            fn(_innerScreenLink, @selector(invalidate));
        }
        _innerScreenLink = nil;
    }
    _boundScreen = screen;
    SEL dlSel = @selector(displayLinkWithTarget:selector:);
    if (screen && [screen respondsToSelector:dlSel]) {
        id (*msgSend)(id, SEL, id, SEL) = (id (*)(id, SEL, id, SEL))objc_msgSend;
        _innerScreenLink = msgSend(screen, dlSel, self, @selector(_sipHandleScreenTick:));
        if (_innerScreenLink) {
            if ([_innerScreenLink respondsToSelector:@selector(setPaused:)]) {
                void (*pauseFn)(id, SEL, BOOL) = (void (*)(id, SEL, BOOL))objc_msgSend;
                pauseFn(_innerScreenLink, @selector(setPaused:), _paused);
            }
            if ([_innerScreenLink respondsToSelector:@selector(addToRunLoop:forMode:)]) {
                void (*addFn)(id, SEL, NSRunLoop *, NSRunLoopMode) =
                    (void (*)(id, SEL, NSRunLoop *, NSRunLoopMode))objc_msgSend;
                NSRunLoop *mainRL = [NSRunLoop mainRunLoop];
                for (NSRunLoopMode mode in _registeredModes) {
                    addFn(_innerScreenLink, @selector(addToRunLoop:forMode:), mainRL, mode);
                }
            }
        }
    }
}

- (void)_sipRebuildScreenLinkForced:(BOOL)forced {
    if (_invalidated) return;
    if (![NSThread isMainThread]) {
        __weak SipVenturaDisplayLink *weakSelf = self;
        dispatch_async(dispatch_get_main_queue(), ^{
            [weakSelf _sipRebuildScreenLinkForced:forced];
        });
        return;
    }
    if (!_target) {
        [self invalidate];
        return;
    }
    NSScreen *resolved = [self _sipResolveScreen];
    if (!forced && _innerScreenLink != nil && resolved != nil && resolved == _boundScreen) {
        return;
    }
    _lastRebuildAttemptTime = CACurrentMediaTime();
    [self _sipCreateInnerScreenLink:resolved];
    [self _sipSyncWatchdogTimer];
}

- (void)_sipRegisterObservers {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    [nc addObserver:self
           selector:@selector(_sipHandleScreenOrWakeNotification:)
               name:NSApplicationDidChangeScreenParametersNotification
             object:nil];
    [nc addObserver:self
           selector:@selector(_sipHandleScreenOrWakeNotification:)
               name:NSApplicationDidBecomeActiveNotification
             object:nil];
    [nc addObserver:self
           selector:@selector(_sipHandleWindowScreenNotification:)
               name:NSWindowDidChangeScreenNotification
             object:nil];
    [nc addObserver:self
           selector:@selector(_sipHandleWindowOcclusionNotification:)
               name:NSWindowDidChangeOcclusionStateNotification
             object:nil];
    NSNotificationCenter *wsNc = [[NSWorkspace sharedWorkspace] notificationCenter];
    [wsNc addObserver:self
             selector:@selector(_sipHandleScreenOrWakeNotification:)
                 name:NSWorkspaceScreensDidWakeNotification
               object:nil];
}

- (void)_sipUnregisterObservers {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
    [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:self];
}

- (void)_sipHandleScreenOrWakeNotification:(NSNotification *)note {
    (void)note;
    if (_invalidated) return;
    _consecutiveRebuilds = 0;
    _lastHardwareTickTime = CACurrentMediaTime();
    if ([self _sipIsWindowVisible]) {
        [self _sipRebuildScreenLinkForced:YES];
    } else {
        [self _sipSyncWatchdogTimer];
    }
}

- (void)_sipHandleWindowScreenNotification:(NSNotification *)note {
    if (_invalidated) return;
    NSWindow *win = [self _sipResolveWindow];
    if (win && note.object && note.object != win) {
        return;
    }
    _consecutiveRebuilds = 0;
    [self _sipRebuildScreenLinkForced:NO];
}

- (void)_sipHandleWindowOcclusionNotification:(NSNotification *)note {
    if (_invalidated) return;
    NSWindow *win = [self _sipResolveWindow];
    if (win && note.object && note.object != win) {
        return;
    }
    _lastHardwareTickTime = CACurrentMediaTime();
    _consecutiveRebuilds = 0;
    if ([self _sipIsWindowVisible]) {
        NSScreen *resolved = [self _sipResolveScreen];
        if (!_innerScreenLink || (resolved && resolved != _boundScreen)) {
            [self _sipCreateInnerScreenLink:resolved];
        }
    }
    [self _sipSyncWatchdogTimer];
}

- (void)_sipEnsureWatchdogInstalledOnRunLoop:(NSRunLoop *)runloop mode:(NSRunLoopMode)mode {
    if (_invalidated) return;
    if (!_watchdogTimer) {
        // Low-overhead 15Hz stall monitor (passive when NSScreenDisplayLink is ticking or window is occluded)
        double interval = 1.0 / 15.0;
        __weak SipVenturaDisplayLink *weakSelf = self;
        _watchdogTimer = [NSTimer timerWithTimeInterval:interval
                                                repeats:YES
                                                  block:^(NSTimer * _Nonnull timer) {
            SipVenturaDisplayLink *strongSelf = weakSelf;
            if (!strongSelf) {
                [timer invalidate];
                return;
            }
            [strongSelf _sipHandleWatchdogTick:timer];
        }];
        [_watchdogTimer setTolerance:0.03];
    }
    [runloop addTimer:_watchdogTimer forMode:mode];
    [self _sipSyncWatchdogTimer];
}

- (void)_sipSyncWatchdogTimer {
    if (!_watchdogTimer) return;
    if (_invalidated || _paused || _registeredModes.count == 0 || ![self _sipIsWindowVisible]) {
        [_watchdogTimer setFireDate:[NSDate distantFuture]];
    } else {
        double delay = _innerScreenLink ? 0.25 : (1.0 / [self _sipTargetHz]);
        [_watchdogTimer setFireDate:[NSDate dateWithTimeIntervalSinceNow:delay]];
    }
}

- (void)_sipFireTargetTick {
    id strongTarget = _target;
    SEL sel = _selector;
    if (!strongTarget || !sel) {
        [self invalidate];
        return;
    }
    void (*fire)(id, SEL, id) = (void (*)(id, SEL, id))objc_msgSend;
    fire(strongTarget, sel, self);
}

- (void)_sipHandleScreenTick:(id)sender {
    (void)sender;
    if (_invalidated || _paused) return;
    CFTimeInterval now = CACurrentMediaTime();
    _lastHardwareTickTime = now;
    _lastFallbackTimestamp = now;
    _consecutiveRebuilds = 0;
    [self _sipFireTargetTick];
}

- (void)_sipHandleWatchdogTick:(NSTimer *)timer {
    (void)timer;
    if (_invalidated || _paused || ![self _sipIsWindowVisible]) {
        [self _sipSyncWatchdogTimer];
        return;
    }
    if (!_target) {
        [self invalidate];
        return;
    }
    CFTimeInterval now = CACurrentMediaTime();
    // If hardware NSScreenDisplayLink ticked within 250ms, remain completely passive (zero CPU).
    if (_innerScreenLink != nil && (now - _lastHardwareTickTime) <= 0.25) {
        return;
    }
    _lastFallbackTimestamp = now;
    // Exponential backoff (3s -> 6s -> 12s -> 24s) to prevent NSScreenDisplayLink churn
    double backoff = 3.0 * (double)(1ULL << (_consecutiveRebuilds < 3 ? _consecutiveRebuilds : 3));
    if ((now - _lastRebuildAttemptTime) >= backoff) {
        _consecutiveRebuilds += 1;
        [self _sipRebuildScreenLinkForced:YES];
    }
    [self _sipFireTargetTick];
}

- (void)addToRunLoop:(NSRunLoop *)runloop forMode:(NSRunLoopMode)mode {
    if (_invalidated || !runloop || !mode) return;
    [_registeredModes addObject:mode];
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(addToRunLoop:forMode:)]) {
        void (*fn)(id, SEL, NSRunLoop *, NSRunLoopMode) =
            (void (*)(id, SEL, NSRunLoop *, NSRunLoopMode))objc_msgSend;
        fn(_innerScreenLink, @selector(addToRunLoop:forMode:), runloop, mode);
    }
    [self _sipEnsureWatchdogInstalledOnRunLoop:runloop mode:mode];
}

- (void)removeFromRunLoop:(NSRunLoop *)runloop forMode:(NSRunLoopMode)mode {
    if (!runloop || !mode) return;
    [_registeredModes removeObject:mode];
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(removeFromRunLoop:forMode:)]) {
        void (*fn)(id, SEL, NSRunLoop *, NSRunLoopMode) =
            (void (*)(id, SEL, NSRunLoop *, NSRunLoopMode))objc_msgSend;
        fn(_innerScreenLink, @selector(removeFromRunLoop:forMode:), runloop, mode);
    }
    [self _sipSyncWatchdogTimer];
}

- (BOOL)isPaused {
    return _paused;
}

- (void)setPaused:(BOOL)paused {
    BOOL wasPaused = _paused;
    _paused = paused;
    if (!paused && wasPaused) {
        _lastHardwareTickTime = CACurrentMediaTime();
        _consecutiveRebuilds = 0;
        NSScreen *resolved = [self _sipResolveScreen];
        if (!_innerScreenLink || (resolved && resolved != _boundScreen)) {
            [self _sipCreateInnerScreenLink:resolved];
        }
    }
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(setPaused:)]) {
        void (*fn)(id, SEL, BOOL) = (void (*)(id, SEL, BOOL))objc_msgSend;
        fn(_innerScreenLink, @selector(setPaused:), paused);
    }
    [self _sipSyncWatchdogTimer];
}

- (SipCAFrameRateRange)preferredFrameRateRange {
    return _frameRateRange;
}

- (void)setPreferredFrameRateRange:(SipCAFrameRateRange)range {
    _frameRateRange = range;
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(setPreferredFrameRateRange:)]) {
        void (*fn)(id, SEL, SipCAFrameRateRange) =
            (void (*)(id, SEL, SipCAFrameRateRange))objc_msgSend;
        fn(_innerScreenLink, @selector(setPreferredFrameRateRange:), range);
    }
}

- (NSInteger)preferredFramesPerSecond {
    return (_frameRateRange.preferred > 0.0f) ? (NSInteger)_frameRateRange.preferred : 0;
}

- (void)setPreferredFramesPerSecond:(NSInteger)fps {
    float f = (fps > 0) ? (float)fps : 0.0f;
    _frameRateRange = (SipCAFrameRateRange){f, f, f};
}

- (NSInteger)frameInterval {
    return 1;
}

- (void)setFrameInterval:(NSInteger)interval {
    (void)interval;
}

- (CFTimeInterval)timestamp {
    CFTimeInterval now = CACurrentMediaTime();
    if (_innerScreenLink && (now - _lastHardwareTickTime) <= 0.25 &&
        [_innerScreenLink respondsToSelector:@selector(timestamp)]) {
        CFTimeInterval (*fn)(id, SEL) = (CFTimeInterval (*)(id, SEL))objc_msgSend;
        CFTimeInterval ts = fn(_innerScreenLink, @selector(timestamp));
        if (ts > 0.0) return ts;
    }
    return _lastFallbackTimestamp > 0.0 ? _lastFallbackTimestamp : now;
}

- (CFTimeInterval)duration {
    CFTimeInterval now = CACurrentMediaTime();
    if (_innerScreenLink && (now - _lastHardwareTickTime) <= 0.25 &&
        [_innerScreenLink respondsToSelector:@selector(duration)]) {
        CFTimeInterval (*fn)(id, SEL) = (CFTimeInterval (*)(id, SEL))objc_msgSend;
        CFTimeInterval d = fn(_innerScreenLink, @selector(duration));
        if (d > 0.0) return d;
    }
    return 1.0 / [self _sipTargetHz];
}

- (CFTimeInterval)targetTimestamp {
    CFTimeInterval now = CACurrentMediaTime();
    if (_innerScreenLink && (now - _lastHardwareTickTime) <= 0.25 &&
        [_innerScreenLink respondsToSelector:@selector(targetTimestamp)]) {
        CFTimeInterval (*fn)(id, SEL) = (CFTimeInterval (*)(id, SEL))objc_msgSend;
        CFTimeInterval tts = fn(_innerScreenLink, @selector(targetTimestamp));
        if (tts > 0.0) return tts;
    }
    return [self timestamp] + [self duration];
}

- (void)invalidate {
    if (_invalidated) return;
    _invalidated = YES;
    _paused = YES;
    [self _sipUnregisterObservers];
    [_registeredModes removeAllObjects];
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(invalidate)]) {
        void (*fn)(id, SEL) = (void (*)(id, SEL))objc_msgSend;
        fn(_innerScreenLink, @selector(invalidate));
    }
    _innerScreenLink = nil;
    if (_watchdogTimer) {
        [_watchdogTimer invalidate];
        _watchdogTimer = nil;
    }
    _target = nil;
}

- (void)dealloc {
    [self invalidate];
}

@end

static id sip_view_displayLinkWithTarget_selector(NSView *self, SEL _cmd, id target, SEL sel) {
    (void)_cmd;
    return [[SipVenturaDisplayLink alloc] initWithView:self
                                                window:[self window]
                                                target:target
                                              selector:sel];
}

static id sip_window_displayLinkWithTarget_selector(NSWindow *self, SEL _cmd, id target, SEL sel) {
    (void)_cmd;
    return [[SipVenturaDisplayLink alloc] initWithView:[self contentView]
                                                window:self
                                                target:target
                                              selector:sel];
}

static void sip_app_activate(NSApplication *self, SEL _cmd) {
    (void)_cmd;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [self activateIgnoringOtherApps:YES];
#pragma clang diagnostic pop
}

static NSMenuItem *sip_menuitem_sectionHeaderWithTitle(id self, SEL _cmd, NSString *title) {
    (void)self;
    (void)_cmd;
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:(title ?: @"") action:nil keyEquivalent:@""];
    [item setEnabled:NO];
    return item;
}

static id sip_menuitem_badge(NSMenuItem *self, SEL _cmd) {
    (void)self;
    (void)_cmd;
    return nil;
}

static void sip_menuitem_setBadge(NSMenuItem *self, SEL _cmd, id badge) {
    (void)self;
    (void)_cmd;
    (void)badge;
}

void sip_macos_install_ventura_compat(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        SEL dlSel = @selector(displayLinkWithTarget:selector:);
        if (![NSView instancesRespondToSelector:dlSel]) {
            class_addMethod([NSView class], dlSel, (IMP)sip_view_displayLinkWithTarget_selector, "@@:@:");
        }
        if (![NSWindow instancesRespondToSelector:dlSel]) {
            class_addMethod([NSWindow class], dlSel, (IMP)sip_window_displayLinkWithTarget_selector, "@@:@:");
        }
        SEL actSel = @selector(activate);
        if (![NSApplication instancesRespondToSelector:actSel]) {
            class_addMethod([NSApplication class], actSel, (IMP)sip_app_activate, "v@:");
        }
        SEL secSel = @selector(sectionHeaderWithTitle:);
        if (![NSMenuItem respondsToSelector:secSel]) {
            class_addMethod(object_getClass((id)[NSMenuItem class]), secSel, (IMP)sip_menuitem_sectionHeaderWithTitle, "@@:@");
        }
        if (![NSMenuItem instancesRespondToSelector:@selector(badge)]) {
            class_addMethod([NSMenuItem class], @selector(badge), (IMP)sip_menuitem_badge, "@@:");
        }
        if (![NSMenuItem instancesRespondToSelector:@selector(setBadge:)]) {
            class_addMethod([NSMenuItem class], @selector(setBadge:), (IMP)sip_menuitem_setBadge, "v@:@");
        }
    });
}

__attribute__((constructor))
static void sip_ventura_early_ctor(void) {
    sip_macos_install_ventura_compat();
}

@interface SipVenturaCompatLoader : NSObject
@end

@implementation SipVenturaCompatLoader
+ (void)load {
    sip_macos_install_ventura_compat();
}
@end
