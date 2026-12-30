import test from "node:test";
import assert from "node:assert/strict";
import { run, summarizeStep, mainArg } from "../src/index.js";
import { toolOk } from "../src/step-summary.js";

function sseResponse(events) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(ctl) {
      for (const ev of events) {
        ctl.enqueue(enc.encode(`data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`));
      }
      ctl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctl.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" }
  });
}

test("库存工具步骤摘要：DENIED 识别为失败、正常结果与参数清晰展示", () => {
  const denied = JSON.stringify({ status: "DENIED", note: "你没有工厂 ABZ1 的查询权限, 请向用户说明无法查询该工厂" });
  assert.equal(toolOk(denied), false);
  assert.match(summarizeStep("get_stock_snapshot", { plant: "ABZ1", material: "1ADZF5-1ZA11" }, denied, false), /没有工厂 ABZ1/);
  assert.equal(mainArg("resolve_material", { material_hint: "1ADZF5-1ZA11", plant: "ABZ1" }), "1ADZF5-1ZA11 · ABZ1");
  assert.equal(mainArg("get_stock_snapshot", { material: "1ADZF5-1ZA11", plant: "ABZ1", lgort: "S33F" }), "1ADZF5-1ZA11 · ABZ1 · S33F");

  const okMat = JSON.stringify({ found: 1, materials: [{ matnr: "1ADZF5-1ZA11", mtart: "FERT" }] });
  assert.equal(toolOk(okMat), true);
  assert.equal(summarizeStep("resolve_material", { material_hint: "1ADZF5-1ZA11" }, okMat, true), "匹配 1ADZF5-1ZA11（FERT）");

  const okStock = JSON.stringify({ location_rows: 1, unit: "EA", totals: { labst: 240 } });
  assert.equal(summarizeStep("get_stock_snapshot", { plant: "ABZ1", material: "1ADZF5-1ZA11", lgort: "S33F" }, okStock, true), "1 个库位，非限制 240 EA");
});

test("多模态图片：粘贴图片以 image_url 发送给模型，SAP 运行记录保持纯文本", async () => {
  const captured = { startQ: "", finishAnswer: "", modelBody: null };
  const fakeImg = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const client = {
    root: "https://sap.local/sap/bc/zai_agent",
    async startRun(p) {
      captured.startQ = p.question;
      return { runId: "R_IMG", model: "vision-1", tools: [], systemPrompt: "", limits: { maxModelCalls: 10, maxToolCalls: 10 } };
    },
    async finishRun(p) { captured.finishAnswer = p.answer; return { ok: true }; },
    modelFetch() {
      return async (_url, init) => {
        captured.modelBody = JSON.parse(init.body);
        return new Response(JSON.stringify({
          id: "m1", object: "chat.completion", created: 1, model: "vision-1",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "图片里是料号 1ADZF5-1ZA11。" } }],
          usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 }
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      };
    }
  };

  const res = await run({
    question: "",
    images: [{ dataUrl: fakeImg, name: "shot.png", mime: "image/png" }],
    client
  });
  assert.match(captured.startQ, /\[图片 × 1\]/);
  const userMsg = captured.modelBody.messages.find(m => m.role === "user");
  assert.ok(Array.isArray(userMsg.content));
  assert.equal(userMsg.content[0].type, "text");
  assert.equal(userMsg.content[1].type, "image_url");
  assert.equal(userMsg.content[1].image_url.url, fakeImg);
  assert.equal(res.answer, "图片里是料号 1ADZF5-1ZA11。");
});

test("前端直连 SSE 流式：实时推送思考与正文增量，绕过 SAP 模型转发，400 自动去掉思考参数重试", async () => {
  let sapModelCalled = 0;
  const directCalls = [];
  const events = [];

  const client = {
    root: "https://sap.local/sap/bc/zai_agent",
    async startRun() {
      return {
        runId: "R_DIR", model: "DS_V4", tools: [], systemPrompt: "",
        directLlm: { endpointUrl: "https://llm.corp/v1/chat/completions", apiModel: "deepseek-r1", authType: "BEARER", temperature: 0.2, maxTokens: 4096, thinkMode: "DS1" },
        limits: { maxModelCalls: 10, maxToolCalls: 10, contextTokens: 128000 }
      };
    },
    async finishRun() { return { ok: true }; },
    modelFetch() {
      return async () => { sapModelCalled++; throw new Error("should not call SAP model proxy"); };
    }
  };

  const fakeDirectFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    directCalls.push({ url, auth: init.headers.get("Authorization"), body });
    if (directCalls.length === 1) {
      // 模拟网关不认 chat_template_kwargs → 返回 400，触发自动去掉重试
      return new Response(JSON.stringify({ error: { message: "unknown field chat_template_kwargs" } }), { status: 400 });
    }
    return sseResponse([
      { id: "c1", object: "chat.completion.chunk", created: 1, model: "deepseek-r1",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "先分析" }, finish_reason: null }] },
      { id: "c1", object: "chat.completion.chunk", created: 1, model: "deepseek-r1",
        choices: [{ index: 0, delta: { reasoning_content: "问题。" }, finish_reason: null }] },
      { id: "c1", object: "chat.completion.chunk", created: 1, model: "deepseek-r1",
        choices: [{ index: 0, delta: { content: "库存为 " }, finish_reason: null }] },
      { id: "c1", object: "chat.completion.chunk", created: 1, model: "deepseek-r1",
        choices: [{ index: 0, delta: { content: "240 EA。" }, finish_reason: "stop" }] },
      { id: "c1", object: "chat.completion.chunk", created: 1, model: "deepseek-r1",
        choices: [], usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 } }
    ]);
  };

  const res = await run({
    question: "查下库存",
    context: { think: true },
    directLlm: { enabled: true, apiKey: "sk-test", fetch: fakeDirectFetch },
    onEvent: e => events.push(e),
    client
  });

  assert.equal(sapModelCalled, 0);
  assert.equal(directCalls.length, 2);
  assert.equal(directCalls[0].url, "https://llm.corp/v1/chat/completions");
  assert.equal(directCalls[0].auth, "Bearer sk-test");
  assert.equal(directCalls[0].body.stream, true);
  assert.deepEqual(directCalls[0].body.chat_template_kwargs, { thinking: true });
  assert.equal(directCalls[1].body.chat_template_kwargs, undefined);

  const thinkDeltas = events.filter(e => e.type === "think_delta").map(e => e.text).join("");
  const textDeltas = events.filter(e => e.type === "text_delta").map(e => e.text).join("");
  assert.equal(thinkDeltas, "先分析问题。");
  assert.equal(textDeltas, "库存为 240 EA。");
  assert.equal(res.streamed, true);
  assert.equal(res.answer, "库存为 240 EA。");
});
