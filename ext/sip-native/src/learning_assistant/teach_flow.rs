//! [INPUT]: user question text and recent conversation history (`AssistantMessage`)
//! [OUTPUT]: `is_active`, `is_new_entry`, and compact `build_prompt` for Sip Learning Assistant's on-demand "带我学透" teaching flow (0 prompt tokens when inactive)
//! [POS]: Optional LearnHarness-inspired pedagogy module invoked solely by `chat.rs` for the Learning Assistant
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use super::AssistantMessage;

const ENTRY_PREFIXES: &[&str] = &[
    "/学透",
    "带我学透",
    "帮我学透",
    "教我学透",
    "彻底学透",
    "一步步教我",
    "用费曼",
];

const ENTRY_CONTAINS: &[&str] = &[
    "带我学透",
    "彻底学透",
    "一步步带我学",
    "learn deeply",
    "teach me deeply",
    "master this concept",
];

const EXIT_PHRASES: &[&str] = &[
    "退出学透",
    "结束学透",
    "退出教学",
    "退出引导",
    "不学了",
    "停止引导",
    "不用引导",
    "直接给答案",
    "换个话题",
    "exit deep learn",
    "stop teaching",
];

const SYSTEM_INTENTS: &[&str] = &[
    "切换主题",
    "深色模式",
    "浅色模式",
    "调大字体",
    "调小字体",
    "修改设置",
    "打开设置",
    "取消订阅",
    "退订",
    "查看订阅",
    "刷新订阅",
    "今日简报",
    "今天推荐",
    "帮我推荐",
    "推荐几篇",
    "5分钟能读完",
    "五分钟能读完",
    "触发同步",
    "多端同步",
];

pub(super) const SUBMISSION_PREFIX: &str = "[学透作答]";

fn is_exit_or_system_intent(q: &str) -> bool {
    EXIT_PHRASES.iter().any(|p| q.contains(p)) || SYSTEM_INTENTS.iter().any(|p| q.contains(p))
}

/// Returns `true` when the current message explicitly starts a new "带我学透" concept session.
pub(super) fn is_new_entry(question: &str) -> bool {
    let q = question.trim().to_lowercase();
    if q.is_empty() || is_exit_or_system_intent(&q) {
        return false;
    }
    ENTRY_PREFIXES.iter().any(|p| q.starts_with(p))
        || ENTRY_CONTAINS.iter().any(|p| q.contains(p))
}

fn has_recall_role_card(content: &str) -> bool {
    if !content.contains("sip-ui") && !content.contains("sip-recall") {
        return false;
    }
    let mut in_recall = false;
    let mut fence_char = '`';
    let mut fence_len = 0usize;

    for line in content.lines() {
        let trimmed = line.trim_start();
        if !in_recall {
            let marker = if trimmed.starts_with("```") {
                Some('`')
            } else if trimmed.starts_with("~~~") {
                Some('~')
            } else {
                None
            };
            if let Some(ch) = marker {
                let len = trimmed.chars().take_while(|c| *c == ch).count();
                let header = trimmed[len..].trim().to_ascii_lowercase();
                if header == "sip-recall"
                    || header.starts_with("sip-ui recall")
                    || header.starts_with("sip-ui  recall")
                {
                    in_recall = true;
                    fence_char = ch;
                    fence_len = len;
                }
            }
        } else {
            let closing_len = trimmed.chars().take_while(|c| *c == fence_char).count();
            if closing_len >= fence_len && trimmed[closing_len..].trim().is_empty() {
                in_recall = false;
                continue;
            }
            let lower = trimmed.to_ascii_lowercase();
            let role_val = lower
                .strip_prefix("role:")
                .or_else(|| trimmed.strip_prefix("role：").map(|s| s.trim()))
                .or_else(|| lower.strip_prefix("stage:"))
                .or_else(|| lower.strip_prefix("phase:"));
            if let Some(val) = role_val {
                let v = val.trim().trim_matches(|c| c == '"' || c == '\'');
                if matches!(v, "probe" | "predict" | "check" | "transfer") {
                    return true;
                }
            }
            // JSON fallback inside a sip-ui recall fence
            if lower.contains("\"role\"")
                && (lower.contains("\"probe\"")
                    || lower.contains("\"predict\"")
                    || lower.contains("\"check\"")
                    || lower.contains("\"transfer\""))
            {
                return true;
            }
        }
    }
    false
}

/// Returns `true` when the "带我学透" teaching protocol should be injected for this turn.
/// Ordinary assistant chat returns `false` so zero extra prompt tokens are spent.
pub(super) fn is_active(question: &str, history: &[AssistantMessage]) -> bool {
    let q = question.trim().to_lowercase();
    if q.is_empty() {
        return false;
    }
    if q.starts_with(SUBMISSION_PREFIX) {
        return true;
    }
    if is_exit_or_system_intent(&q) {
        return false;
    }
    if is_new_entry(question) {
        return true;
    }
    let Some(last_assistant) = history
        .iter()
        .rev()
        .find(|m| m.role == "assistant" && !m.content.trim().is_empty())
    else {
        return false;
    };
    if has_recall_role_card(&last_assistant.content) {
        return true;
    }
    // Continue if the last assistant turn is an unfinished teach flow (no final digest note yet).
    if last_assistant.content.contains("曾展示结构化卡片：")
        && (last_assistant.content.contains("[role:probe]")
            || last_assistant.content.contains("[role:predict]")
            || last_assistant.content.contains("[role:check]")
            || last_assistant.content.contains("[role:transfer]"))
    {
        return true;
    }
    // Continue if the user just tapped the bare "带我学透" button and is now replying with a concept.
    if let Some(last_user) = history
        .iter()
        .rev()
        .find(|m| m.role == "user" && !m.content.trim().is_empty())
    {
        if is_new_entry(&last_user.content) && last_user.content.trim().chars().count() <= 8 {
            return true;
        }
    }
    false
}

/// Builds a concise (~700-char) teaching prompt for the active "带我学透" turn.
pub(super) fn build_prompt(new_entry: bool) -> String {
    let entry_hint = if new_entry {
        "- 本轮是新概念入口：若读者已写出具体概念，先静默调用一次 `sip_search_knowledge` 查找其在 Sip 读过的文章、书、播客或划线，优先用熟悉前提做类比（库里有记录只代表接触过，不代表已掌握）。若只发了「带我学透」未写概念，直接简短问清想学透哪个概念，可顺带提 1～2 个近期读过的话题供选。"
    } else {
        "- 本轮是进行中的学透回合：结合读者上一轮的选择、理由和把握度直接推进下一步，不要重新开场。"
    };

    format!(
        r#"【带我学透 · 引导式教学协议】
目标：从读者已稳固理解的前提出发，让目标概念显得理所当然，而不只是听起来眼熟。
表达纪律：直接推进理解或澄清误区，严禁表演教学法（不要说「现在进入第一步：摸底」「接下来我用预测-讲解-检验法」）。不使用 emoji，不使用 Markdown 表格。
硬性约束：
- 严禁只推书、推文章、列书单或给几条泛泛建议就结束！本模式是手把手带读者从零推演、边猜边练，而不是资源推荐。
- 续流硬规则：在最终输出 `推导笔记` 卡片之前，每一轮回复末尾都必须附带一张 `sip-ui recall` 交互卡片，绝不能只输出纯文字就断掉。
{entry_hint}

各阶段明确交接契约（严格照做，不要跳过）：
- **摸底（`probe`）**：新概念先用 1 张 `sip-ui recall`（`role: probe`）定位认知地板与边界，不要大段科普。
- **收到 `[学透作答] 阶段：probe` 后**：若摸底已够定起点，本轮**必须**同时输出：① 一张 3～6 节点的 ```mermaid `graph TD` 最小依赖路径图（`已有前提 --> 关键桥梁 --> 目标概念`），跳过已掌握节点；② 第 1 个待学节点的 `sip-ui recall`（`role: predict`）卡片，立即开始第一步推演。
- **收到 `[学透作答] 阶段：predict` 后**：先直面点评读者的选择与理由（哪部分对、哪部分怎么偏差），再用**具体的正反对比示例**讲透这一步的底层机制，末尾**必须**附一张 `sip-ui recall`（`role: check`，默认折叠在按钮后，绝不在讲解中途打断）。
- **收到 `[学透作答] 阶段：check` 后**：根据对错与把握度诊断——很确定但答错 = 深层误解，原地修补；不太确定但答对 = 脆弱理解，巩固推导理由；「不知道」= 诚实盲区，退回更简单前提搭桥。没通过就原地再出一张 `role: check`；确认稳固且路径图还有未走节点时，**必须立刻推进到下一节点的 `role: predict` 卡片**。
- **迁移小考与收尾（`transfer` → `digest`）**：所有核心节点都通过后，出 1 道不点破考点名称的新场景应用题（`sip-ui recall`，`role: transfer`，配 2 条渐进 `hint:`）；答错或依赖重提示时换全新情境重测一次。通过或读者要求收尾时，输出一张 ```sip-ui digest（`title: 推导笔记：<概念>`，2～4 条 `claim: 前提 → 结论`、`evidence: 核心直觉/推导`、`caveat: 适用边界或常见误区`），方便一键存入笔记。

仅可使用以下卡片语法（记录间用 `---` 分隔，无需 JSON 转义；`role` 必须为 `probe` / `predict` / `check` / `transfer` 之一）：
```mermaid
graph TD
  a["已有前提"] --> b["关键桥梁"]
  b --> c["目标概念"]
```

```sip-ui recall
title: 简短标题
role: probe
mode: choice
---
q: 具体问题
options: 选项A | 选项B | 选项C | 选项D
answer: 0
hint: 渐进提示（可多行，transfer 必填 2 条）
explain: 简短解析
```
（开放预测或简答可用 `mode: cloze`，省略 `options`。）

```sip-ui digest
title: 推导笔记：概念名
---
claim: 前提 → 结论
evidence: 核心直觉或关键推导
caveat: 适用边界或常见误区
```"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assistant_msg(content: &str) -> AssistantMessage {
        AssistantMessage {
            id: "a-1".into(),
            role: "assistant".into(),
            content: content.into(),
            created_at: 1,
            model: None,
            persona_id: None,
            persona_name: None,
            persona_avatar: None,
            kind: Some("chat".into()),
            picks: Vec::new(),
            refs: Vec::new(),
            tool_calls: Vec::new(),
            pending_actions: Vec::new(),
            memory_diff: None,
            memory_sources: None,
            unread: false,
        }
    }

    #[test]
    fn explicit_entries_activate_teach_flow() {
        for q in [
            "/学透 KV Cache",
            "带我学透贝叶斯",
            "带我学透：注意力机制",
            "帮我彻底学透期权",
            "一步步教我理解 TCP 拥塞控制",
            "teach me deeply about CRDT",
        ] {
            assert!(is_new_entry(q), "expected new entry for {q:?}");
            assert!(is_active(q, &[]), "expected active for {q:?}");
        }
    }

    #[test]
    fn submission_and_role_card_continue_teach_flow() {
        assert!(is_active("[学透作答] 阶段：predict\n题目：...", &[]));
        assert!(is_active(
            "[学透作答] 阶段：probe\n题目：写小说最卡在哪？\n选择：A. 让人代入",
            &[]
        ));
        let history = vec![assistant_msg(
            "先猜一步：\n```sip-ui recall\ntitle: 预测\nrole: predict\nmode: choice\n---\nq: 接下来会怎样？\noptions: A | B\nanswer: 0\n```",
        )];
        assert!(is_active("我觉得是第二个，因为显存不够了", &history));

        let history_fullwidth = vec![assistant_msg(
            "```sip-ui recall\ntitle：摸底\nrole：probe\nmode：choice\n---\nq：test\n```",
        )];
        assert!(is_active("选 A", &history_fullwidth));
    }

    #[test]
    fn exit_and_system_intents_leave_teach_flow() {
        let history = vec![assistant_msg(
            "```sip-ui recall\ntitle: 检验\nrole: check\nmode: choice\n---\nq: test\noptions: A | B\nanswer: 0\n```",
        )];
        for q in [
            "退出学透",
            "结束学透，直接给答案",
            "帮我切换深色模式",
            "今天推荐什么文章",
            "帮我推荐几篇 5分钟能读完的文章",
        ] {
            assert!(!is_active(q, &history), "expected inactive for {q:?}");
        }
    }

    #[test]
    fn ordinary_chat_and_plain_recall_do_not_activate() {
        for q in ["你好", "这本书讲了什么", "帮我总结这篇论文", "出 3 道自测题"] {
            assert!(!is_active(q, &[]), "expected inactive for {q:?}");
        }
        let plain_recall = vec![assistant_msg(
            "```sip-ui recall\ntitle: 自测\nmode: choice\n---\nq: test\noptions: A | B\nanswer: 0\n```",
        )];
        assert!(!is_active("那第二题呢", &plain_recall));
    }

    #[test]
    fn finished_digest_does_not_keep_flow_sticky() {
        let digest = vec![assistant_msg(
            "```sip-ui digest\ntitle: 推导笔记：KV Cache\n---\nclaim: A → B\nevidence: 因为\n```",
        )];
        assert!(!is_active("对了明天天气不错", &digest));
    }

    #[test]
    fn bare_entry_prompt_continues_when_user_replies_with_concept() {
        let mut user = assistant_msg("带我学透");
        user.role = "user".to_string();
        let reply = assistant_msg("你想学透什么概念？比如你最近看的 KV Cache、贝叶斯定理？");
        assert!(is_active("KV Cache", &[user, reply]));
    }
}
