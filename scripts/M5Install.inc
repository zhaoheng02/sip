// [INPUT]: 固定版本文件清单、用户的下载和移除操作。
// [OUTPUT]: 仅在五个文件全部校验后报告可用。慢速或失败时优先按字节续传备用源。
// [POS]: 单一安装队列串行改动私有模型目录。不传正文和声音数据。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
#import <CommonCrypto/CommonDigest.h>
// 安装与朗读由独立进程执行。目录只从宿主传入。
static NSString *rootPath;
static NSString *m5Root() { return rootPath; }
static NSDictionary *m5Files() {
    return @{
        @"tokenizer.bin": @[@5484755, @"e3edd1c94d1cbcfa2af2dfe2bec21a60279e6c6640cd6d7160ed1b2e40458c42"],
        @"text_embeddings.qint8.bin": @[@67075888, @"c243fc9390ca901423c11b77576da55374c99fbfd1b2b81c6900b3c59b342134"],
        @"backbone.onnx": @[@34381878, @"c512168dbb97708c45ece8c9c534a66f11f0aba2650df9b039d78b704f6e0ed8"],
        @"depth_frame.onnx": @[@75661653, @"113f5d3c8e18f9f0c85cc4cd85cfdffde96a1078a946469688fe9e68a880c071"],
        @"codec_decoder_cached.onnx": @[@187174915, @"3a3ddfc33d6b88bc4bcdc7c7fe131fea34aa095ffa66f88d7f8171108aafd28d"],
    };
}
static const int64_t m5Total= 369779089 ;
static BOOL m5Validate(NSString *path,NSArray *info) {
    NSData *file=[NSData dataWithContentsOfFile:path options:NSDataReadingMappedAlways error:nil];
    if(file.length!=[info[0] unsignedLongLongValue])return NO;
    uint8_t digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(file.bytes,(CC_LONG)file.length,digest);
    NSMutableString *hex=[NSMutableString string];
    for(auto b:digest)[hex appendFormat:@"%02x",b];
    return [hex isEqualToString:info[1]];
}

// -4 表示该版本无引擎，-3 空间不足，-2 失败，-1 未装，0…99 下载，100 已装。
@interface SipM5Install : NSObject <NSURLSessionDataDelegate>
@property(atomic) int status;
@property(nonatomic,strong) NSOperationQueue *queue;
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSURLSessionDataTask *task;
@property(nonatomic,strong) NSFileHandle *sink;
@property(nonatomic) int64_t received;
@property(nonatomic) int64_t sample;
@property(nonatomic) int64_t previous;
@property(nonatomic) double since;
@property(nonatomic) BOOL triedOther;
@property(atomic) BOOL mirror;
@property(nonatomic) BOOL resumed;
@property(nonatomic) BOOL retriedClean;
@property(nonatomic,copy) NSString *name;
@property(nonatomic) int64_t done;
@end
@implementation SipM5Install
- (instancetype)init {
    if((self=[super init])) {
        _status=-1;
        _queue=[NSOperationQueue new];
        _queue.maxConcurrentOperationCount=1;
        _queue.qualityOfService=NSQualityOfServiceUtility;
        NSURLSessionConfiguration *config=NSURLSessionConfiguration.ephemeralSessionConfiguration;
        config.timeoutIntervalForRequest=45;
        config.timeoutIntervalForResource=3600;
        _session=[NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:_queue];
        NSDictionary *files=m5Files();
        BOOL complete=YES;
        for(NSString *name in files) {
            NSString *path=[m5Root() stringByAppendingPathComponent:name];
            if([[NSFileManager.defaultManager attributesOfItemAtPath:path error:nil] fileSize]!=[files[name][0] unsignedLongLongValue])complete=NO;
        }
        if(complete) {
            if([NSFileManager.defaultManager fileExistsAtPath:[m5Root() stringByAppendingPathComponent:@"verified"]])_status=100;
            else { _status=0; [self begin:NO]; }
        }
    }
    return self;
}
- (void)begin:(BOOL)network {
    [self.queue addOperationWithBlock:^{
        if(self.task||self.status==100)return;
        self.mirror=NO;
        self.status=0;
        self.done=0;
        NSString *root=m5Root();
        NSFileManager *fm=NSFileManager.defaultManager;
        if(![fm createDirectoryAtPath:root withIntermediateDirectories:YES attributes:nil error:nil]){self.status=-3;return;}
        [[NSURL fileURLWithPath:root] setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil];
        [fm removeItemAtPath:[root stringByAppendingPathComponent:@"verified"] error:nil];
        for(NSString *name in m5Files()) {
            NSArray *info=m5Files()[name];
            NSString *p=[root stringByAppendingPathComponent:name];
            if(m5Validate(p,info))self.done+=[info[0] longLongValue];
            else [fm removeItemAtPath:p error:nil];
        }
        if(!network&&self.done!=m5Total){self.status=-2;return;}
        [self advance];
    }];
}
- (void)advance {
    NSFileManager *fm=NSFileManager.defaultManager;
    self.status=(int)MIN(99,self.done*100/m5Total);
    for(NSString *name in [m5Files().allKeys sortedArrayUsingSelector:@selector(compare:)]) {
        if([fm fileExistsAtPath:[m5Root() stringByAppendingPathComponent:name]])continue;
        self.name=name;
        self.triedOther=NO;
        self.retriedClean=NO;
        [self fetch];
        return;
    }
    self.status=self.done==m5Total&&[NSData.data writeToFile:[m5Root() stringByAppendingPathComponent:@"verified"] atomically:YES]?100:-2;
}
- (NSString*)partial {
    return [m5Root() stringByAppendingPathComponent:[self.name stringByAppendingString:@".part"]];
}
- (void)closeTask {
    [self.task cancel];
    self.task=nil;
    [self.sink closeAndReturnError:nil];
    self.sink=nil;
}
- (void)cancel:(BOOL)remove {
    [self.queue addOperationWithBlock:^{
        [self closeTask];
        if(remove){
            [NSFileManager.defaultManager removeItemAtPath:m5Root() error:nil];
            self.status=[NSFileManager.defaultManager fileExistsAtPath:m5Root()]?-2:-1;
        } else if(self.status!=100) self.status=-1;
    }];
}
- (int64_t)expected {return [m5Files()[self.name][0] longLongValue];}
- (void)progress {
    self.status=(int)MIN(99,(self.done+self.received)*100/m5Total);
}
- (void)watch:(NSURLSessionTask*)task {
    // 使用单调时钟。无响应 10 秒，或连续 20 秒低于 384 KiB/s，才换源一次。
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,10*NSEC_PER_SEC),dispatch_get_global_queue(QOS_CLASS_UTILITY,0),^{
        [self.queue addOperationWithBlock:^{
            if(self.task!=task||self.triedOther)return;
            double now=NSProcessInfo.processInfo.systemUptime;
            double wait=now-self.since;
            int64_t delta=self.received-self.sample;
            if(self.received==self.previous || (wait>=19.5 && delta<wait*384*1024 && [self expected]-self.received>1024*1024)) {
                [self retry:NO];
                return;
            }
            self.previous=self.received;
            if(wait>=19.5){self.sample=self.received;self.since=now;}
            [self watch:task];
        }];
    });
}
- (void)fetch {
    NSFileManager *fm=NSFileManager.defaultManager;
    self.received=[[fm attributesOfItemAtPath:self.partial error:nil] fileSize];
    if(self.received>=[self expected]){
        [fm removeItemAtPath:self.partial error:nil];
        self.received=0;
    }
    self.resumed=self.received>0;
    self.previous=self.sample=self.received;
    self.since=NSProcessInfo.processInfo.systemUptime;
    NSString *host=self.mirror?@"hf-mirror.com":@"huggingface.co";
    NSString *url=[NSString stringWithFormat:@"https://%@/watertang/M5-TTS-50M-ONNX-iOS-Lite/resolve/0718f4d85d0ea81d87400e8c31d091ecaaa67b2e/%@?download=true",host,self.name];
    NSMutableURLRequest *req=[NSMutableURLRequest requestWithURL:[NSURL URLWithString:url]];
    [req setValue:@"identity" forHTTPHeaderField:@"Accept-Encoding"];
    if(self.resumed)[req setValue:[NSString stringWithFormat:@"bytes=%lld-",self.received] forHTTPHeaderField:@"Range"];
    self.task=[self.session dataTaskWithRequest:req];
    [self progress];
    [self.task resume];
    if(!self.triedOther)[self watch:self.task];
}
- (void)retry:(BOOL)corrupt {
    [self closeTask];
    if(corrupt)[NSFileManager.defaultManager removeItemAtPath:self.partial error:nil];
    if(!self.triedOther) {
        self.triedOther=YES;
        self.mirror=!self.mirror;
    } else if(corrupt&&self.resumed&&!self.retriedClean) {
        self.retriedClean=YES;
    } else { self.status=-2; return; }
    [self fetch];
}
- (void)URLSession:(NSURLSession*)session dataTask:(NSURLSessionDataTask*)task
  didReceiveResponse:(NSURLResponse*)response completionHandler:(void (^)(NSURLSessionResponseDisposition))reply {
    if(task!=self.task){reply(NSURLSessionResponseCancel);return;}
    NSHTTPURLResponse *http=(NSHTTPURLResponse*)response;
    NSInteger code=http.statusCode;
    if(code==200) {
        self.received=self.previous=self.sample=0;
        self.resumed=NO;
    }else if(code==206){
        NSString *range=[NSString stringWithFormat:@"bytes %lld-%lld/%lld",self.received,[self expected]-1,[self expected]];
        if(![[http valueForHTTPHeaderField:@"Content-Range"] isEqualToString:range]){
            reply(NSURLSessionResponseCancel); [self retry:YES]; return;
        }
    }else { reply(NSURLSessionResponseCancel); [self retry:code==416]; return; }
    if(response.expectedContentLength>=0&&response.expectedContentLength!=[self expected]-self.received){
        reply(NSURLSessionResponseCancel);[self retry:NO];return;
    }
    if(!self.received && ![NSData.data writeToFile:self.partial atomically:YES]){
        reply(NSURLSessionResponseCancel); [self closeTask];self.status=-3;return;
    }
    self.sink=[NSFileHandle fileHandleForWritingAtPath:self.partial];
    if(!self.sink||![self.sink seekToOffset:self.received error:nil]){
        reply(NSURLSessionResponseCancel); [self closeTask];self.status=-3;return;
    }
    reply(NSURLSessionResponseAllow);
}
- (void)URLSession:(NSURLSession*)session dataTask:(NSURLSessionDataTask*)task didReceiveData:(NSData*)data {
    if(task!=self.task)return;
    if(data.length>uint64_t([self expected]-self.received)){[self retry:YES];return;}
    if(![self.sink writeData:data error:nil]){[self closeTask];self.status=-3;return;}
    self.received+=data.length;
    [self progress];
}
- (void)URLSession:(NSURLSession*)session task:(NSURLSessionTask*)task didCompleteWithError:(NSError*)error {
    if(self.task!=task)return;
    [self.sink closeAndReturnError:nil];
    self.sink=nil;
    if(error||self.received!=[self expected]){[self retry:NO];return;}
    if(!m5Validate(self.partial,m5Files()[self.name])){[self retry:YES];return;}
    self.task=nil;
    NSString *path=[m5Root() stringByAppendingPathComponent:self.name];
    if(![NSFileManager.defaultManager moveItemAtPath:self.partial toPath:path error:nil]){self.status=-3;return;}
    self.done+=self.received;
    [self advance];
}
@end
static SipM5Install *m5Install() {
    static SipM5Install *value=[SipM5Install new];
    return value;
}
extern "C" int sip_m5_status(void) {return m5Install().status;}
extern "C" bool sip_m5_mirror(void) {return m5Install().mirror;}
