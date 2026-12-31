// [INPUT]: safari_extension.rs 从阻塞线程请求状态或打开偏好设置。
// [OUTPUT]: 读取 Safari 的启用状态。只为内置的扩展打开系统设置。
// [POS]: SafariServices 的异步回调留在主队列。调用线程限时等待。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
#import <Foundation/Foundation.h>
#import <SafariServices/SafariServices.h>

enum {
    SipSafariUnknown = -1,
    SipSafariMissing = 0,
    SipSafariDisabled = 1,
    SipSafariEnabled = 2,
    SipSafariOpened = 3,
};

int sip_safari_extension(int openPreferences) {
    @autoreleasepool {
        NSString *identifier = @"ai.qiaomu.sip.browser.Extension";
        NSURL *plugins = NSBundle.mainBundle.builtInPlugInsURL;
        NSURL *url = [plugins URLByAppendingPathComponent:@"Sip Extension Extension.appex"];
        if (!url || ![[NSBundle bundleWithURL:url].bundleIdentifier isEqualToString:identifier]) {
            return SipSafariMissing;
        }
        if (NSThread.isMainThread) return SipSafariUnknown;

        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block int result = SipSafariUnknown;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (openPreferences) {
                [SFSafariApplication showPreferencesForExtensionWithIdentifier:identifier
                    completionHandler:^(NSError *error) {
                        if (!error) result = SipSafariOpened;
                        dispatch_semaphore_signal(done);
                    }];
            } else {
                [SFSafariExtensionManager getStateOfSafariExtensionWithIdentifier:identifier
                    completionHandler:^(SFSafariExtensionState *state, NSError *error) {
                        if (!error && state) result = state.isEnabled ? SipSafariEnabled : SipSafariDisabled;
                        dispatch_semaphore_signal(done);
                    }];
            }
        });
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC))) {
            return SipSafariUnknown;
        }
        return result;
    }
}
