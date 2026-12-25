/**
 * [INPUT]: macOS AppKit (NSApplication, NSView, NSWindow, NSScreen, NSMenuItem), QuartzCore (CACurrentMediaTime), and Objective-C runtime (objc/runtime.h, objc/message.h).
 * [OUTPUT]: Objective-C +load compatibility shim (and explicit C symbol sip_macos_install_ventura_compat) restoring macOS 14 Sonoma AppKit/QuartzCore selectors on macOS 13 Ventura: -[NSView displayLinkWithTarget:selector:], -[NSWindow displayLinkWithTarget:selector:], full CADisplayLink surface (preferredFrameRateRange, targetTimestamp, timestamp, duration, paused, addToRunLoop:forMode:, invalidate), and -[NSApplication activate].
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
    id _target;
    SEL _selector;
    id _innerScreenLink;
    NSTimer *_fallbackTimer;
    BOOL _paused;
    BOOL _invalidated;
    SipCAFrameRateRange _frameRateRange;
    CFTimeInterval _lastFallbackTimestamp;
}
- (instancetype)initWithScreen:(NSScreen *)screen target:(id)target selector:(SEL)sel;
@end

@implementation SipVenturaDisplayLink

- (instancetype)initWithScreen:(NSScreen *)screen target:(id)target selector:(SEL)sel {
    self = [super init];
    if (self) {
        _target = target;
        _selector = sel;
        _paused = NO;
        _invalidated = NO;
        _frameRateRange = (SipCAFrameRateRange){0.0f, 0.0f, 0.0f};
        _lastFallbackTimestamp = CACurrentMediaTime();

        NSScreen *resolvedScreen = screen ?: [NSScreen mainScreen] ?: [[NSScreen screens] firstObject];
        SEL dlSel = @selector(displayLinkWithTarget:selector:);
        if (resolvedScreen && [resolvedScreen respondsToSelector:dlSel]) {
            id (*msgSend)(id, SEL, id, SEL) = (id (*)(id, SEL, id, SEL))objc_msgSend;
            _innerScreenLink = msgSend(resolvedScreen, dlSel, self, @selector(_sipHandleScreenTick:));
        }
    }
    return self;
}

- (void)_sipHandleScreenTick:(id)sender {
    (void)sender;
    if (_invalidated || _paused) return;
    id strongTarget = _target;
    SEL sel = _selector;
    if (strongTarget && sel) {
        void (*fire)(id, SEL, id) = (void (*)(id, SEL, id))objc_msgSend;
        fire(strongTarget, sel, self);
    }
}

- (void)_sipHandleFallbackTimer:(NSTimer *)timer {
    (void)timer;
    if (_invalidated || _paused) return;
    _lastFallbackTimestamp = CACurrentMediaTime();
    id strongTarget = _target;
    SEL sel = _selector;
    if (strongTarget && sel) {
        void (*fire)(id, SEL, id) = (void (*)(id, SEL, id))objc_msgSend;
        fire(strongTarget, sel, self);
    }
}

- (void)addToRunLoop:(NSRunLoop *)runloop forMode:(NSRunLoopMode)mode {
    if (_invalidated || !runloop || !mode) return;
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(addToRunLoop:forMode:)]) {
        void (*fn)(id, SEL, NSRunLoop *, NSRunLoopMode) =
            (void (*)(id, SEL, NSRunLoop *, NSRunLoopMode))objc_msgSend;
        fn(_innerScreenLink, @selector(addToRunLoop:forMode:), runloop, mode);
    } else {
        if (!_fallbackTimer) {
            double hz = (_frameRateRange.preferred >= 1.0f) ? (double)_frameRateRange.preferred : 60.0;
            _fallbackTimer = [NSTimer timerWithTimeInterval:(1.0 / hz)
                                                     target:self
                                                   selector:@selector(_sipHandleFallbackTimer:)
                                                   userInfo:nil
                                                    repeats:YES];
        }
        [runloop addTimer:_fallbackTimer forMode:mode];
    }
}

- (void)removeFromRunLoop:(NSRunLoop *)runloop forMode:(NSRunLoopMode)mode {
    if (!runloop || !mode) return;
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(removeFromRunLoop:forMode:)]) {
        void (*fn)(id, SEL, NSRunLoop *, NSRunLoopMode) =
            (void (*)(id, SEL, NSRunLoop *, NSRunLoopMode))objc_msgSend;
        fn(_innerScreenLink, @selector(removeFromRunLoop:forMode:), runloop, mode);
    }
}

- (BOOL)isPaused {
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(isPaused)]) {
        BOOL (*fn)(id, SEL) = (BOOL (*)(id, SEL))objc_msgSend;
        return fn(_innerScreenLink, @selector(isPaused));
    }
    return _paused;
}

- (void)setPaused:(BOOL)paused {
    _paused = paused;
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(setPaused:)]) {
        void (*fn)(id, SEL, BOOL) = (void (*)(id, SEL, BOOL))objc_msgSend;
        fn(_innerScreenLink, @selector(setPaused:), paused);
    }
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
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(timestamp)]) {
        CFTimeInterval (*fn)(id, SEL) = (CFTimeInterval (*)(id, SEL))objc_msgSend;
        CFTimeInterval ts = fn(_innerScreenLink, @selector(timestamp));
        if (ts > 0.0) return ts;
    }
    return _lastFallbackTimestamp > 0.0 ? _lastFallbackTimestamp : CACurrentMediaTime();
}

- (CFTimeInterval)duration {
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(duration)]) {
        CFTimeInterval (*fn)(id, SEL) = (CFTimeInterval (*)(id, SEL))objc_msgSend;
        CFTimeInterval d = fn(_innerScreenLink, @selector(duration));
        if (d > 0.0) return d;
    }
    if (_frameRateRange.preferred >= 1.0f) {
        return 1.0 / (double)_frameRateRange.preferred;
    }
    return 1.0 / 60.0;
}

- (CFTimeInterval)targetTimestamp {
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(targetTimestamp)]) {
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
    if (_innerScreenLink && [_innerScreenLink respondsToSelector:@selector(invalidate)]) {
        void (*fn)(id, SEL) = (void (*)(id, SEL))objc_msgSend;
        fn(_innerScreenLink, @selector(invalidate));
    }
    _innerScreenLink = nil;
    if (_fallbackTimer) {
        [_fallbackTimer invalidate];
        _fallbackTimer = nil;
    }
    _target = nil;
}

- (void)dealloc {
    [self invalidate];
}

@end

static id sip_view_displayLinkWithTarget_selector(NSView *self, SEL _cmd, id target, SEL sel) {
    (void)_cmd;
    NSScreen *screen = [[self window] screen] ?: [NSScreen mainScreen];
    return [[SipVenturaDisplayLink alloc] initWithScreen:screen target:target selector:sel];
}

static id sip_window_displayLinkWithTarget_selector(NSWindow *self, SEL _cmd, id target, SEL sel) {
    (void)_cmd;
    NSScreen *screen = [self screen] ?: [NSScreen mainScreen];
    return [[SipVenturaDisplayLink alloc] initWithScreen:screen target:target selector:sel];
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
