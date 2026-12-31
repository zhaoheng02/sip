/**
 * [INPUT]: Rust 工作线程传入 iCloud 目录或文件绝对路径、临时副本路径与等待超时。
 * [OUTPUT]: 提供 sip_macos_icloud_is_ubiquitous_path、sip_macos_icloud_materialize、sip_macos_icloud_read_file、sip_macos_icloud_write_file、sip_macos_icloud_list_dir、sip_macos_icloud_delete_file。
 * [POS]: macOS 桌面端 iCloud 云盘协调桥接层（ARC / 纯 Foundation）。通过 NSFileCoordinator 协调原子读写与删除、识别 .icloud 占位符、触发并有界等待下载、使用 NSFileVersion 自动消解 _sip/ 内部冲突。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
#import <Foundation/Foundation.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

static void sip_write_err(char *buf, size_t len, NSString *msg) {
    if (!buf || len == 0) return;
    const char *utf8 = (msg ?: @"iCloud 操作失败").UTF8String;
    if (!utf8) {
        buf[0] = '\0';
        return;
    }
    strlcpy(buf, utf8, len);
}

static NSString *sip_path_str(const char *path) {
    if (!path || !path[0]) return nil;
    return [NSString stringWithUTF8String:path];
}

static BOOL sip_is_sip_internal_path(NSString *path) {
    return path && [path containsString:@"/_sip/"];
}

bool sip_macos_icloud_is_ubiquitous_path(const char *path) {
    @autoreleasepool {
        NSString *nsPath = sip_path_str(path);
        if (!nsPath.length) return false;
        if ([nsPath containsString:@"/Library/Mobile Documents/"]) return true;
        NSURL *url = [NSURL fileURLWithPath:nsPath];
        NSNumber *isUbiq = nil;
        if ([url getResourceValue:&isUbiq forKey:NSURLIsUbiquitousItemKey error:NULL] && isUbiq.boolValue) {
            return true;
        }
        return false;
    }
}

static BOOL sip_resolve_conflicts(NSURL *url, NSFileCoordinator *coordinator) {
    NSArray<NSFileVersion *> *conflicts = [NSFileVersion unresolvedConflictVersionsOfItemAtURL:url];
    if (!conflicts.count) return YES;
    NSFileVersion *current = [NSFileVersion currentVersionOfItemAtURL:url];
    NSFileVersion *winner = current;
    for (NSFileVersion *v in conflicts) {
        NSDate *wDate = winner.modificationDate ?: NSDate.distantPast;
        NSDate *vDate = v.modificationDate ?: NSDate.distantPast;
        if ([vDate compare:wDate] == NSOrderedDescending) {
            winner = v;
        }
    }
    if (winner && current && winner != current) {
        __block NSError *replaceErr = nil;
        NSError *coordErr = nil;
        [coordinator coordinateWritingItemAtURL:url
                                        options:NSFileCoordinatorWritingForReplacing
                                          error:&coordErr
                                     byAccessor:^(NSURL *coordinatedURL) {
            [winner replaceItemAtURL:coordinatedURL options:0 error:&replaceErr];
        }];
        if (coordErr || replaceErr) return NO;
    }
    for (NSFileVersion *v in conflicts) {
        v.resolved = YES;
    }
    [NSFileVersion removeOtherVersionsOfItemAtURL:url error:NULL];
    NSNumber *stillConflicted = nil;
    [url getResourceValue:&stillConflicted forKey:NSURLUbiquitousItemHasUnresolvedConflictsKey error:NULL];
    return !stillConflicted.boolValue;
}

static BOOL sip_materialize_url(NSURL *url, uint32_t timeout_ms, NSFileCoordinator *coordinator, char *err_buf, size_t err_len) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *nsPath = url.path;
    NSString *parentPath = nsPath.stringByDeletingLastPathComponent;
    NSString *name = nsPath.lastPathComponent;
    NSString *placeholderPath = [parentPath stringByAppendingPathComponent:[NSString stringWithFormat:@".%@.icloud", name]];

    BOOL exists = [fm fileExistsAtPath:nsPath];
    BOOL isPlaceholder = !exists && [fm fileExistsAtPath:placeholderPath];

    if (!exists && !isPlaceholder) {
        return YES; // 文件本身不存在（非占位）
    }

    // 1. 若有未解决冲突且位于 _sip/ 内部，自动取最新版本并清理冲突标记。
    if (exists) {
        NSNumber *hasConflict = nil;
        [url getResourceValue:&hasConflict forKey:NSURLUbiquitousItemHasUnresolvedConflictsKey error:NULL];
        if (hasConflict.boolValue && sip_is_sip_internal_path(nsPath)) {
            if (!sip_resolve_conflicts(url, coordinator)) {
                sip_write_err(err_buf, err_len, @"此文件有 iCloud 冲突，请先在云盘核对副本");
                return NO;
            }
        }
    }

    // 2. 检查下载状态；若为占位符或非 Current，主动触发下载并有界等待。
    NSString *status = nil;
    [url getResourceValue:&status forKey:NSURLUbiquitousItemDownloadingStatusKey error:NULL];
    BOOL needsDownload = isPlaceholder
        || [status isEqualToString:NSURLUbiquitousItemDownloadingStatusNotDownloaded]
        || [status isEqualToString:NSURLUbiquitousItemDownloadingStatusDownloaded];
    if (!needsDownload) return YES;

    NSError *dlErr = nil;
    BOOL requested = [fm startDownloadingUbiquitousItemAtURL:url error:&dlErr];
    uint32_t elapsed = 0;
    uint32_t step = 200;
    while (elapsed < timeout_ms) {
        NSString *curStatus = nil;
        [url getResourceValue:&curStatus forKey:NSURLUbiquitousItemDownloadingStatusKey error:NULL];
        BOOL nowExists = [fm fileExistsAtPath:nsPath];
        if (nowExists &&
            ![curStatus isEqualToString:NSURLUbiquitousItemDownloadingStatusNotDownloaded] &&
            ![curStatus isEqualToString:NSURLUbiquitousItemDownloadingStatusDownloaded]) {
            return YES;
        }
        [NSThread sleepForTimeInterval:(double)step / 1000.0];
        elapsed += step;
    }

    NSString *finalStatus = nil;
    [url getResourceValue:&finalStatus forKey:NSURLUbiquitousItemDownloadingStatusKey error:NULL];
    if ([fm fileExistsAtPath:nsPath] &&
        ![finalStatus isEqualToString:NSURLUbiquitousItemDownloadingStatusNotDownloaded]) {
        return YES;
    }
    if (!requested && isPlaceholder) {
        sip_write_err(err_buf, err_len, @"iCloud 正在下载同步文件，请稍后重试");
        return NO;
    }
    sip_write_err(err_buf, err_len, @"iCloud 正在下载同步文件，请稍后重试");
    return NO;
}

bool sip_macos_icloud_materialize(const char *path, uint32_t timeout_ms, char *err_buf, size_t err_len) {
    @autoreleasepool {
        NSString *nsPath = sip_path_str(path);
        if (!nsPath.length) {
            sip_write_err(err_buf, err_len, @"无效的 iCloud 文件路径");
            return false;
        }
        NSURL *url = [NSURL fileURLWithPath:nsPath];
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        return sip_materialize_url(url, timeout_ms, coordinator, err_buf, err_len);
    }
}

bool sip_macos_icloud_read_file(const char *path, const char *dest_tmp_path, uint32_t timeout_ms, char *err_buf, size_t err_len) {
    @autoreleasepool {
        NSString *nsPath = sip_path_str(path);
        NSString *nsDest = sip_path_str(dest_tmp_path);
        if (!nsPath.length || !nsDest.length) {
            sip_write_err(err_buf, err_len, @"无效的 iCloud 读取路径");
            return false;
        }
        NSURL *url = [NSURL fileURLWithPath:nsPath];
        NSURL *destURL = [NSURL fileURLWithPath:nsDest];
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];

        if (!sip_materialize_url(url, timeout_ms, coordinator, err_buf, err_len)) {
            return false;
        }

        __block BOOL copied = NO;
        __block NSError *innerErr = nil;
        NSError *coordErr = nil;
        [coordinator coordinateReadingItemAtURL:url
                                        options:NSFileCoordinatorReadingWithoutChanges
                                          error:&coordErr
                                     byAccessor:^(NSURL *coordinatedURL) {
            NSFileManager *fm = NSFileManager.defaultManager;
            if (![fm fileExistsAtPath:coordinatedURL.path]) {
                return;
            }
            [fm removeItemAtURL:destURL error:NULL];
            copied = [fm copyItemAtURL:coordinatedURL toURL:destURL error:&innerErr];
        }];
        if (coordErr || innerErr) {
            sip_write_err(err_buf, err_len, (coordErr ?: innerErr).localizedDescription);
            return false;
        }
        return copied;
    }
}

bool sip_macos_icloud_write_file(const char *src_tmp_path, const char *target_path, char *err_buf, size_t err_len) {
    @autoreleasepool {
        NSString *nsSrc = sip_path_str(src_tmp_path);
        NSString *nsTarget = sip_path_str(target_path);
        if (!nsSrc.length || !nsTarget.length) {
            sip_write_err(err_buf, err_len, @"无效的 iCloud 写入路径");
            return false;
        }
        NSURL *srcURL = [NSURL fileURLWithPath:nsSrc];
        NSURL *targetURL = [NSURL fileURLWithPath:nsTarget];
        NSURL *parentURL = targetURL.URLByDeletingLastPathComponent;
        NSFileManager *fm = NSFileManager.defaultManager;
        NSError *dirErr = nil;
        if (![fm createDirectoryAtURL:parentURL withIntermediateDirectories:YES attributes:nil error:&dirErr]) {
            sip_write_err(err_buf, err_len, dirErr.localizedDescription ?: @"无法创建 iCloud 目录");
            return false;
        }

        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        __block BOOL ok = NO;
        __block NSError *innerErr = nil;
        NSError *coordErr = nil;
        [coordinator coordinateWritingItemAtURL:targetURL
                                        options:NSFileCoordinatorWritingForReplacing
                                          error:&coordErr
                                     byAccessor:^(NSURL *coordinatedURL) {
            NSString *tmpName = [NSString stringWithFormat:@".sip-tmp-%@", NSUUID.UUID.UUIDString];
            NSURL *stagingURL = [coordinatedURL.URLByDeletingLastPathComponent URLByAppendingPathComponent:tmpName];
            if (![fm copyItemAtURL:srcURL toURL:stagingURL error:&innerErr]) {
                return;
            }
            if ([fm fileExistsAtPath:coordinatedURL.path]) {
                NSURL *resultURL = nil;
                ok = [fm replaceItemAtURL:coordinatedURL
                            withItemAtURL:stagingURL
                           backupItemName:nil
                                  options:0
                         resultingItemURL:&resultURL
                                    error:&innerErr];
            } else {
                ok = [fm moveItemAtURL:stagingURL toURL:coordinatedURL error:&innerErr];
            }
            if (!ok) {
                [fm removeItemAtURL:stagingURL error:NULL];
            }
        }];
        if (coordErr || innerErr || !ok) {
            sip_write_err(err_buf, err_len, (coordErr ?: innerErr).localizedDescription ?: @"写入 iCloud 文件失败");
            return false;
        }
        return true;
    }
}

bool sip_macos_icloud_list_dir(const char *dir_path, char *out_json, size_t out_len) {
    if (!out_json || out_len < 4) return false;
    out_json[0] = '\0';
    @autoreleasepool {
        NSString *nsDir = sip_path_str(dir_path);
        if (!nsDir.length) {
            strlcpy(out_json, "[]", out_len);
            return true;
        }
        NSURL *dirURL = [NSURL fileURLWithPath:nsDir isDirectory:YES];
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        __block NSMutableDictionary<NSString *, NSDictionary *> *byName = [NSMutableDictionary dictionary];
        __block BOOL ok = YES;
        NSError *coordErr = nil;
        [coordinator coordinateReadingItemAtURL:dirURL
                                        options:NSFileCoordinatorReadingWithoutChanges
                                          error:&coordErr
                                     byAccessor:^(NSURL *coordinatedURL) {
            NSFileManager *fm = NSFileManager.defaultManager;
            BOOL isDir = NO;
            if (![fm fileExistsAtPath:coordinatedURL.path isDirectory:&isDir] || !isDir) {
                return;
            }
            NSArray<NSString *> *names = [fm contentsOfDirectoryAtPath:coordinatedURL.path error:NULL];
            if (!names) {
                ok = NO;
                return;
            }
            for (NSString *rawName in names) {
                if (!rawName.length || [rawName hasPrefix:@"_sip_tmp_"] || [rawName hasPrefix:@".sip-tmp-"]) {
                    continue;
                }
                BOOL isPlaceholder = NO;
                NSString *cleanName = rawName;
                if ([rawName hasPrefix:@"."] && [rawName hasSuffix:@".icloud"] && rawName.length > 8) {
                    cleanName = [rawName substringWithRange:NSMakeRange(1, rawName.length - 8)];
                    isPlaceholder = YES;
                } else if ([rawName isEqualToString:@".DS_Store"]) {
                    continue;
                }
                NSURL *entryURL = [coordinatedURL URLByAppendingPathComponent:rawName];
                NSDictionary *attrs = [fm attributesOfItemAtPath:entryURL.path error:NULL];
                BOOL entryIsDir = [attrs[NSFileType] isEqualToString:NSFileTypeDirectory];
                unsigned long long size = isPlaceholder ? 0 : [attrs[NSFileSize] unsignedLongLongValue];
                NSDate *mtime = attrs[NSFileModificationDate];
                long long mtimeMs = mtime ? (long long)llround([mtime timeIntervalSince1970] * 1000.0) : 0;

                NSDictionary *existing = byName[cleanName];
                if (existing && ![existing[@"isPlaceholder"] boolValue] && isPlaceholder) {
                    continue; // 已有落地文件，忽略同名占位符
                }
                byName[cleanName] = @{
                    @"name": cleanName,
                    @"isDir": @(entryIsDir),
                    @"size": @(size),
                    @"mtimeMs": @(mtimeMs),
                    @"isPlaceholder": @(isPlaceholder),
                };
            }
        }];
        if (coordErr || !ok) return false;
        NSData *json = [NSJSONSerialization dataWithJSONObject:byName.allValues options:0 error:NULL];
        if (!json.length || json.length >= out_len) return false;
        memcpy(out_json, json.bytes, json.length);
        out_json[json.length] = '\0';
        return true;
    }
}

bool sip_macos_icloud_delete_file(const char *path, char *err_buf, size_t err_len) {
    @autoreleasepool {
        NSString *nsPath = sip_path_str(path);
        if (!nsPath.length) return true;
        NSURL *url = [NSURL fileURLWithPath:nsPath];
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        __block NSError *innerErr = nil;
        NSError *coordErr = nil;
        [coordinator coordinateWritingItemAtURL:url
                                        options:NSFileCoordinatorWritingForDeleting
                                          error:&coordErr
                                     byAccessor:^(NSURL *coordinatedURL) {
            NSFileManager *fm = NSFileManager.defaultManager;
            if (![fm fileExistsAtPath:coordinatedURL.path]) return;
            [fm removeItemAtURL:coordinatedURL error:&innerErr];
        }];
        if (coordErr || innerErr) {
            sip_write_err(err_buf, err_len, (coordErr ?: innerErr).localizedDescription ?: @"删除 iCloud 文件失败");
            return false;
        }
        return true;
    }
}
