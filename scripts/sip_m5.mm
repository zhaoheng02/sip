// [INPUT]: 安装命令或标准输入的逐行 JSON、M5Model 和已校验的音色。
// [OUTPUT]: 安装时输出进度。朗读时输出小端长度和 24 kHz 单声道 WAV。
// [POS]: 归一化后的断句交给 M5Model。 仅在 Mac 私人构建中运行。正文不进入参数、文件名或日志。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
#import <Foundation/Foundation.h>
#include <algorithm>
#include <iostream>
#include "M5Install.inc"
#include "M5Model.inc"

static int install() {
    SipM5Install *job=m5Install();
    [job begin:YES];
    int previous=-1;
    for(;;) {
        @autoreleasepool {
            [job.queue waitUntilAllOperationsAreFinished];
            const int pct=job.status;
            if(pct!=previous) fprintf(stderr,"M5 %s %d%%\n",job.mirror?"HF-Mirror":"Hugging Face",pct);
            previous=pct;
            if(pct==100)return 0;
            if(pct<0)return 1;
            [NSThread sleepForTimeInterval:.35];
        }
    }
}

static void put32(uint32_t n) { std::cout.write(reinterpret_cast<const char*>(&n),4); }
static void put16(uint16_t n) { std::cout.write(reinterpret_cast<const char*>(&n),2); }

static void render(sipm5::Model &model, NSDictionary *request) {
    NSString *text=request[@"text"],*voice=request[@"voice"];
    if(![text isKindOfClass:NSString.class] || ![voice isKindOfClass:NSString.class] ||
       !text.length || text.length>4096 || !sipM5Voices()[voice])throw std::runtime_error("request");
    std::vector<int16_t> pcm;
    model.speak(text,voice,0,[]{return false;},[&](NSData *chunk){
        const auto samples=static_cast<const float *>(chunk.bytes);
        for(size_t i=0;i<chunk.length/sizeof(float);i++)
            pcm.push_back((int16_t)lrintf(std::clamp(samples[i],-1.f,1.f)*32767.f));
        if(pcm.size()>24000*240)throw std::runtime_error("length");
    });
    if(pcm.empty())throw std::runtime_error("empty");
    uint32_t size=uint32_t(pcm.size()*2);
    put32(44+size);
    std::cout<<"RIFF";put32(36+size);std::cout<<"WAVEfmt ";
    put32(16);put16(1);put16(1);put32(24000);put32(48000);put16(2);put16(16);
    std::cout<<"data";put32(size);
    std::cout.write(reinterpret_cast<const char*>(pcm.data()),size).flush();
}

int main(int argc,char **argv) {
    @autoreleasepool {
        if(argc!=3)return 2;
        rootPath=[NSString stringWithUTF8String:argv[2]];
        if(!rootPath.isAbsolutePath)return 2;
        if(!strcmp(argv[1],"--install"))return install();
        if(strcmp(argv[1],"--read"))return 2;
        for(NSString *file in m5Files())
            if(!m5Validate([rootPath stringByAppendingPathComponent:file],m5Files()[file]))return 3;
        try {
            sipm5::Model model(rootPath);
            std::string line;
            while(std::getline(std::cin,line)) @autoreleasepool {
                NSData *bytes=[NSData dataWithBytes:line.data() length:line.size()];
                id req=[NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
                if(![req isKindOfClass:NSDictionary.class])return 4;
                render(model,req);
            }
        } catch(const std::exception &) {return 5;}
    }
    return 0;
}
