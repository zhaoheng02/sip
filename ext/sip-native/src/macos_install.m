// [INPUT]: macos_install.rs 传入 UTF-8 文件系统路径。
// [OUTPUT]: 查询挂载卷只读标记、目录可写状态，以及目标 .app 包是否已有其他进程运行。
// [POS]: 仅在 macOS 编译并链接至 libsip_macos_cookies.a，供 macos_install.rs 调用。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#include <sys/mount.h>
#include <unistd.h>

int sip_macos_is_read_only_volume(const char *path) {
    if (!path || !*path) return 0;
    struct statfs st;
    if (statfs(path, &st) != 0) return 0;
    return (st.f_flags & MNT_RDONLY) != 0 ? 1 : 0;
}

int sip_macos_is_dir_writable(const char *path) {
    if (!path || !*path) return 0;
    @autoreleasepool {
        NSString *nsPath = [NSString stringWithUTF8String:path];
        if (!nsPath) return 0;
        return [[NSFileManager defaultManager] isWritableFileAtPath:nsPath] ? 1 : 0;
    }
}

int sip_macos_is_bundle_running(const char *bundlePath) {
    if (!bundlePath || !*bundlePath) return 0;
    @autoreleasepool {
        NSString *nsPath = [NSString stringWithUTF8String:bundlePath];
        if (!nsPath) return 0;
        NSString *target = [[[NSURL fileURLWithPath:nsPath] URLByResolvingSymlinksInPath] path];
        if (!target) target = [nsPath stringByStandardizingPath];
        pid_t selfPid = getpid();
        NSArray<NSRunningApplication *> *apps = [[NSWorkspace sharedWorkspace] runningApplications];
        for (NSRunningApplication *app in apps) {
            if (app.processIdentifier == selfPid || app.isTerminated) continue;
            NSURL *url = app.bundleURL;
            if (!url) continue;
            NSString *running = [[url URLByResolvingSymlinksInPath] path];
            if (running && [running isEqualToString:target]) {
                return 1;
            }
        }
        return 0;
    }
}
