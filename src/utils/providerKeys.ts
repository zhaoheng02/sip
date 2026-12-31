/**
 * [INPUT]: 原生预设提供模型服务编号和官方地址。
 * [OUTPUT]: 提供模型、转写和朗读的密钥入口。方舟与豆包语音分开开通。
 * [POS]: 服务地址离开预设站点后，模型设置隐藏官方密钥入口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const providerKeys: Readonly<Record<string, string>> = {
  "deepseek": "https://platform.deepseek.com/api_keys",
  "siliconflow": "https://cloud.siliconflow.cn/account/ak",
  "openrouter": "https://openrouter.ai/settings/keys",
  "tokendance": "https://tokendance.space/keys",
  "opencode-go": "https://opencode.ai/auth",
  "anthropic": "https://platform.claude.com/settings/keys",
  "openai": "https://platform.openai.com/api-keys",
  "google-gemini": "https://aistudio.google.com/app/apikey",
  "moonshot": "https://platform.moonshot.cn/console/api-keys",
  "zhipu": "https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys",
  "qwen-cn": "https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key",
  "doubao": "https://ai.volcengine.com/console/apikey",
  "minimax-cn": "https://platform.minimax.cn/console/keys",
  "stepfun": "https://platform.stepfun.com/interface-key",
  "qianfan": "https://console.bce.baidu.com/iam/#/iam/apikey/list",
  "hunyuan": "https://console.cloud.tencent.com/hunyuan/api-key",
  "mimo": "https://mimo.mi.com/platform/console",
  "xai": "https://console.x.ai/team/default/api-keys",
  "mistral": "https://console.mistral.ai/api-keys",
  "groq": "https://console.groq.com/keys",
  "perplexity": "https://console.perplexity.ai/",
  "nvidia": "https://build.nvidia.com/settings/api-keys",
  "together": "https://api.together.xyz/settings/api-keys",
  "fireworks": "https://app.fireworks.ai/settings/users/api-keys",
  "cerebras": "https://cloud.cerebras.ai/",
  "speech-doubao": "https://console.volcengine.com/speech/new/setting/apikeys?ResourceID=volc.seedicl.default&projectName=default"
};

export function modelKeyUrl(id: string, base: string, official?: string) {
  if (!official || !providerKeys[id]) return;
  try {
    const target = new URL(base.trim() || official);
    if (!target.username && !target.password && target.origin === new URL(official).origin) return providerKeys[id];
  } catch {
    return;
  }
}

export function asrKeyUrl(id: string) {
  return providerKeys[id === "doubao" ? "speech-doubao" : id === "glm" ? "zhipu" : id];
}
