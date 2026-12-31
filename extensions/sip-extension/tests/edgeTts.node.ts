/**
 * [INPUT]: edgeToken 与 edgeTts 的纯函数。
 * [OUTPUT]: 核对握手令牌、语速、转义和按句换音色，并与桌面端音色清单比对。
 * [POS]: 不访问网络。连接与播放由 edge_tts_e2e.py 验证。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { edgeToken } from "../src/lib/edgeToken.ts";
import { edgeSsml, edgeVoices } from "../src/lib/edgeTts.ts";

test("令牌与桌面端 edge_tts.rs 的校验值一致，五分钟内不变", () => {
  assert.equal(edgeToken(0), "52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6");
  assert.equal(edgeToken(1700000000), "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2");
  assert.equal(edgeToken(1763500000), "48811C5FAE272B19-D47EF460E9312014CC9FBD24B8C6C8ACBF2BF0E492BBB4706EAC5C602A6F2305");
  assert.equal(edgeToken(1763500000.9), edgeToken(1763500000));
});

test("音色清单与桌面端一致", () => {
  const catalog = readFileSync(new URL("../../../src/utils/ttsCatalog.ts", import.meta.url), "utf8");
  for (const [id] of edgeVoices) assert.ok(catalog.includes(id), id);
});

test("SSML 转义文字、换算语速，并为读不了的语言换音色", () => {
  const ssml = edgeSsml('A < B & "C"\u0001', "zh-CN-XiaoxiaoNeural", 1.25);
  assert.match(ssml, /name="zh-CN-XiaoxiaoNeural"><prosody rate="\+25%">A &lt; B &amp; "C" </);
  assert.match(edgeSsml("好", "zh-CN-XiaoxiaoNeural", 0.8), /rate="-20%"/);
  assert.match(edgeSsml("好", "zh-CN-XiaoxiaoNeural", 1), /rate="\+0%"/);
  assert.match(edgeSsml("こんにちは", "zh-CN-XiaoxiaoNeural", 1), /name="ja-JP-NanamiNeural"/);
  assert.match(edgeSsml("你好，世界", "en-US-AriaNeural", 1), /name="zh-CN-XiaoxiaoNeural"/);
  assert.match(edgeSsml("你好，世界", "en-US-AvaMultilingualNeural", 1), /name="en-US-AvaMultilingualNeural"/);
});
