// [INPUT]: 带语言边界的朗读文本、固定摘要的 M5TK1、量化词向量、三个 ONNX 图和私有音色提示。
// [OUTPUT]: 在同一串行线程复用模型。逐批交付 24 kHz 单声道浮点采样。
// [POS]: 文本在设备上分词。参考音只预热解码器。每句独立保存 KV 状态。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
#include "M5Kit/Voices.inc"
#include "onnxruntime_cxx_api.h"
#include <random>
#include <numeric>
#include <cmath>
#include <functional>
#include <unordered_map>
#include <vector>

namespace sipm5 {
using namespace std;
struct Reader {
    const uint8_t *cursor, *end;
    const uint8_t *take(size_t size) {
        if(size_t(end-cursor)<size) throw runtime_error("tokenizer");
        cursor+=size;
        return cursor-size;
    }
    uint32_t number() {
        auto p=take(4);
        return uint32_t(p[0])<<24 | p[1]<<16 | p[2]<<8 | p[3];
    }
    string text() {
        auto n=number();
        return string((const char*)take(n),n);
    }
};

struct Vocabulary {
    NSRegularExpression *pattern;
    NSData *weights;
    unordered_map<string,int> direct;
    unordered_map<uint64_t,pair<int,int>> merges;
    string encoded[256];
    int digits[256];
    static uint64_t key(int a,int b) {return uint64_t(a)<<32 | uint32_t(b);}
    Vocabulary(NSString *root) {
        NSData *data=[NSData dataWithContentsOfFile:[root stringByAppendingPathComponent:@"tokenizer.bin"]];
        if(data.length!=5484755) throw runtime_error("missing vocabulary");
        auto bytes=(const uint8_t*)data.bytes;
        Reader r{bytes,bytes+data.length};
        if(memcmp(r.take(5),"M5TK1",5)||r.number()!=128000||r.number()!=128001) throw runtime_error("vocab version");
        pattern=[NSRegularExpression regularExpressionWithPattern:@(r.text().c_str()) options:0 error:nil];
        if(!pattern) throw runtime_error("split");
        auto count=r.number();
        direct.reserve(count);
        for(unsigned i=0;i<count;i++) {
            auto piece=r.text();
            direct.emplace(piece,r.number());
        }
        for(int i=0;i<256;i++) {
            unichar c=r.number();
            encoded[i]=[NSString stringWithCharacters:&c length:1].UTF8String;
            digits[i]=r.number();
        }
        auto n=r.number();
        merges.reserve(n);
        for(unsigned rank=0;rank<n;rank++) {
            auto a=r.number(), b=r.number(), c=r.number();
            merges.emplace(key(a,b),make_pair(rank,c));
        }
        weights=[NSData dataWithContentsOfFile:[root stringByAppendingPathComponent:@"text_embeddings.qint8.bin"]
                                      options:NSDataReadingMappedIfSafe error:nil];
        if(weights.length!=67075888||memcmp(weights.bytes,"M5Q8",4)) throw runtime_error("weights");
    }
    void piece(NSString *word,vector<int> &ids) const {
        NSData *bytes=[word dataUsingEncoding:NSUTF8StringEncoding];
        vector<int> tokens;
        string full;
        for(NSUInteger i=0;i<bytes.length;i++) {
            uint8_t c=((const uint8_t*)bytes.bytes)[i];
            full+=encoded[c];
            tokens.push_back(digits[c]);
        }
        auto exact=direct.find(full);
        if(exact!=direct.end()) {ids.push_back(exact->second);return;}
        while(tokens.size()>1) {
            int rank=INT_MAX, merged=0;
            size_t at=0;
            for(size_t j=1;j<tokens.size();j++) {
                auto it=merges.find(key(tokens[j-1],tokens[j]));
                if(it!=merges.end() && it->second.first<rank) {
                    rank=it->second.first;
                    merged=it->second.second;
                    at=j;
                }
            }
            if(!at) break;
            tokens[at-1]=merged;
            tokens.erase(tokens.begin()+at);
        }
        ids.insert(ids.end(),tokens.begin(),tokens.end());
    }
    vector<float> input(NSString *text,NSData *prompt,bool english) const {
        // 词表按摘要固定。纯英文句使用 English，其余沿用 Chinese。正文即使含有特殊标记也只按普通文字分词。
        vector<int> ids={128000,129984,129985,129988,129989,129990,4155,129991,129986,english?23392:46023,129987};
        for(NSTextCheckingResult *m in [pattern matchesInString:text options:0 range:NSMakeRange(0,text.length)])
            piece([text substringWithRange:m.range],ids);
        ids.push_back(128001);
        auto scales=(const float*)((const uint8_t*)weights.bytes+16);
        auto table=(const int8_t*)(scales+129992);
        vector<float> features(ids.size()*512+prompt.length/4);
        auto dest=features.data();
        for(int id:ids) {
            if(id<0||id>=129992) throw runtime_error("token id");
            for(int k=0;k<512;k++) *dest++=scales[id]*table[id*512+k];
        }
        memcpy(dest,prompt.bytes,prompt.length);
        return features;
    }
};
using V=Ort::Value;
using Shape=vector<int64_t>;
using Values=vector<V>;
template<class T> static V tensor(Shape s){
    Ort::AllocatorWithDefaultOptions alloc;
    auto v=V::CreateTensor<T>(alloc,s.data(),s.size());
    auto n=v.GetTensorTypeAndShapeInfo().GetElementCount();
    if(n) memset(v.template GetTensorMutableData<T>(),0,n*sizeof(T));
    return v;
}
template<class T> static V from(vector<T> &d,Shape s){
    static auto mem=Ort::MemoryInfo::CreateCpu(OrtArenaAllocator,OrtMemTypeDefault);
    return V::CreateTensor<T>(mem,d.data(),d.size(),s.data(),s.size());
}
struct Net{
    Ort::Session s;
    vector<string> ins,outs;
    vector<const char*> in,out;
    Net(Ort::Env& env,const string& path,Ort::SessionOptions& opt):s(env,path.c_str(),opt){
        Ort::AllocatorWithDefaultOptions a;
        for(size_t i=0;i<s.GetInputCount();i++)ins.push_back(s.GetInputNameAllocated(i,a).get());
        for(size_t i=0;i<s.GetOutputCount();i++)outs.push_back(s.GetOutputNameAllocated(i,a).get());
        for(auto& n:ins)in.push_back(n.c_str());
        for(auto& n:outs)out.push_back(n.c_str());
    }
    Values run(Values args){
        if(args.size()!=in.size())throw runtime_error("input count");
        return s.Run(Ort::RunOptions{nullptr},in.data(),args.data(),args.size(),out.data(),out.size());
    }
};

struct Model {
    Vocabulary vocab;
    Ort::Env env{ORT_LOGGING_LEVEL_ERROR,"sip.m5"};
    Ort::SessionOptions opt;
    unique_ptr<Net> backbone, frameNet, codec;
    Model(NSString *root):vocab(root) {
        string p=string(root.fileSystemRepresentation)+"/";
        opt.SetIntraOpNumThreads((int)min<NSUInteger>(6, NSProcessInfo.processInfo.activeProcessorCount));
        opt.SetInterOpNumThreads(1);
        opt.SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_ALL);
        opt.AddConfigEntry("session.intra_op.allow_spinning","0");
        backbone=make_unique<Net>(env,p+"backbone.onnx",opt);
        frameNet=make_unique<Net>(env,p+"depth_frame.onnx",opt);
        codec=make_unique<Net>(env,p+"codec_decoder_cached.onnx",opt);
    }
    void speak(NSString *text,NSString *voice,int part,const function<bool()> &cancel,
               const function<void(NSData*)> &emit) {
        // 分段在替换数字之后执行。原始播放编号不变，短缩写留在原句。
        NSCharacterSet *stops=[NSCharacterSet characterSetWithCharactersInString:@"。！？!?；;\n"];
        NSCharacterSet *space=NSCharacterSet.whitespaceAndNewlineCharacterSet;
        NSRegularExpression *latin=[NSRegularExpression regularExpressionWithPattern:@"[a-zA-Z]" options:0 error:nil];
        NSRegularExpression *han=[NSRegularExpression regularExpressionWithPattern:@"[一-鿿]" options:0 error:nil];
        // 连续四个英文词才独立切语种，避免缩写逐字切声。
        NSRegularExpression *phrase=[NSRegularExpression regularExpressionWithPattern:
            @"[A-Za-z]{2,}(?:[ '’-]+[A-Za-z]{2,}){3,}" options:0 error:nil];
        NSUInteger at=0;
        while(at<text.length && !cancel()) {
            NSUInteger n=std::min<NSUInteger>(62,text.length-at);
            NSRange span=NSMakeRange(at,n);
            NSRange stop=[text rangeOfCharacterFromSet:stops options:0 range:span];
            if(stop.location!=NSNotFound) n=NSMaxRange(stop)-at;
            else if(at+n<text.length) {
                NSRange gap=[text rangeOfCharacterFromSet:space options:NSBackwardsSearch range:span];
                if(gap.location!=NSNotFound && gap.location>at+20)n=NSMaxRange(gap)-at;
            }
            NSRange window=NSMakeRange(at,n);
            NSRange words=[phrase rangeOfFirstMatchInString:text options:0 range:window];
            if(words.location!=NSNotFound && [han numberOfMatchesInString:text options:0 range:window]) {
                NSRange left=NSMakeRange(at,words.location-at);
                n=[han numberOfMatchesInString:text options:0 range:left] ? left.length : NSMaxRange(words)-at;
            }
            span=[text rangeOfComposedCharacterSequencesForRange:NSMakeRange(at,n)];
            at=NSMaxRange(span);
            NSString *line=[[text substringWithRange:span] stringByTrimmingCharactersInSet:space];
            NSRange all=NSMakeRange(0,line.length);
            if(!line.length || [line rangeOfCharacterFromSet:NSCharacterSet.alphanumericCharacterSet].location==NSNotFound)continue;
            bool english=[latin numberOfMatchesInString:line options:0 range:all]>0 &&
                         ![han numberOfMatchesInString:line options:0 range:all];
            // 仅缓存单个短句。异常结束只换一次种子，防止重播已交付的半句。
            NSMutableArray<NSData*> *chunks=[NSMutableArray array];
            for(int attempt=0;attempt<2&&!cancel();attempt++) {
                [chunks removeAllObjects];
                try {
                    render(line,voice,part+attempt*7919,english,cancel,[&](NSData *chunk){[chunks addObject:chunk];});
                    if(chunks.count) break;
                } catch(const Unstable&) {
                    if(attempt)throw;
                }
            }
            if(cancel())return;
            if(!chunks.count)throw std::runtime_error("empty audio");
            for(NSData *chunk in chunks){if(cancel())return;emit(chunk);}
            part++;
        }
    }
    struct Unstable:std::runtime_error {using std::runtime_error::runtime_error;};
    void render(NSString *text,NSString *voice,int part,bool english,const function<bool()> &cancel,
                const function<void(NSData*)> &emit) {
        NSArray *preset=sipM5Voices()[voice];
        if(!preset||!text.length||text.length>220) throw runtime_error("prompt");
        auto blob=[&](int i){return [[NSData alloc] initWithBase64EncodedString:preset[i] options:0];};
        NSString *reference=[[NSString alloc] initWithData:blob(0) encoding:NSUTF8StringEncoding];
        auto input=vocab.input([reference stringByAppendingString:text],blob(2),english);
        NSData *raw=blob(1);
        vector<int64_t> prefix(raw.length/8);
        memcpy(prefix.data(),raw.bytes,raw.length);
        int64_t plen=prefix.size()/16;
        Net &decoder=*codec, &depth=*frameNet, &back=*backbone;
        int64_t pos=input.size()/512;
        V hidden=from(input,{1,pos,512}),past=tensor<float>({8,2,1,2,0,64});
        vector<int64_t> positions(pos);iota(positions.begin(),positions.end(),0);
        mt19937 gen(1234+part);exponential_distribution<float> exp(1);
        vector<float> noise(16*2051);
        Values state;
        state.push_back(tensor<float>({8,2,1,16,0,64}));
        for(auto s:vector<Shape>{{1, 512, 2}, {1, 1024, 6}, {1, 1024, 6}, {1, 1024, 6}, {1, 768, 8}, {1, 768, 6}, {1, 768, 18}, {1, 768, 54}, {1, 384, 5}, {1, 384, 6}, {1, 384, 18}, {1, 384, 54}, {1, 192, 4}, {1, 192, 6}, {1, 192, 18}, {1, 192, 54}, {1, 96, 3}, {1, 96, 6}, {1, 96, 18}, {1, 96, 54}, {1, 96, 6}})state.push_back(tensor<float>(s));
        vector<int64_t> codes=prefix;int64_t offset=0;
        vector<float> pcm;
        auto decode=[&](){
            int64_t n=codes.size()/16;
            if(!n)return;
            vector<int64_t> trans(n*16);
            for(int i=0;i<n;i++)for(int j=0;j<16;j++)trans[j*n+i]=codes[i*16+j];
            Values f;f.push_back(from(trans,{1,16,n}));auto off=tensor<int64_t>({1});
            *off.GetTensorMutableData<int64_t>()=offset;f.push_back(std::move(off));
            for(auto& v:state)f.push_back(std::move(v));
            auto r=decoder.run(std::move(f));state.clear();
            auto a=r[0].GetTensorData<float>();
            size_t len=r[0].GetTensorTypeAndShapeInfo().GetElementCount();
            if(len!=size_t(n)*1920)throw runtime_error("audio length");
            for(size_t i=offset?0:plen*1920;i<len;i++){
                if(!isfinite(a[i]))throw Unstable("nonfinite");
                pcm.push_back(a[i]);
            }
            // 保留末尾 100 毫秒，最终一批只裁一次尾音。
            if(pcm.size()>2400) {
                emit([NSData dataWithBytes:pcm.data() length:(pcm.size()-2400)*sizeof(float)]);
                pcm.erase(pcm.begin(),pcm.end()-2400);
            }
            offset+=n;codes.clear();
            for(size_t i=1;i<r.size();i++)state.push_back(std::move(r[i]));
        };
        for(int frame=0;frame<420;frame++){
            if(cancel())return;
            Values f;f.push_back(std::move(hidden));f.push_back(from(positions,{1,int64_t(positions.size())}));f.push_back(std::move(past));
            auto b=back.run(std::move(f));past=std::move(b[1]);positions.assign(1,pos++);
            for(auto &x:noise)x=max(exp(gen),numeric_limits<float>::min());
            Values d;d.push_back(std::move(b[0]));d.push_back(from(noise,{16,1,2051}));auto eos=tensor<bool>({1});
            *eos.GetTensorMutableData<bool>()=frame>6;d.push_back(std::move(eos));
            auto y=depth.run(std::move(d));hidden=std::move(y[1]);
            if(y[0].GetTensorTypeAndShapeInfo().GetElementType()!=ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64)throw runtime_error("not int64");
            auto c=y[0].GetTensorData<int64_t>();
            if(all_of(c,c+16,[](int64_t x){return x==0;}))break;
            for(int j=0;j<16;j++)codes.push_back(clamp<int64_t>(c[j]-1,0,2047));
            if(frame==3 || (frame>3&&(frame-3)%16==0))decode();
            if(frame==419)throw Unstable("truncated");
        }
        decode();
        if(pcm.size()<2400)throw Unstable("short audio");
    }
};
} // namespace sipm5
