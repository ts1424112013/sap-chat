/**
 * V1.0 双模型知识协作 + 错误分类 + 引用核验 + 自定义端点隔离 + 库存增强摘要测试
 * 运行：cd agent-bundle && node --test test/knowledge-error.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  run,
  classifyToolError,
  createFailGuard,
  loopStopAnswer,
  registerKnowledgeEvidence,
  verifyKnowledgeCitations,
  summarizeStep
} from "../src/index.js";
import { toolOk } from "../src/step-summary.js";

test("Q02 错误分类解耦：参数错、空数据、SAP权限、网关403 IP拦截 vs 普通403、504、未知错误互不混用", () => {
  const paramErr = classifyToolError('{"ok":false,"errorCode":"PARAM_ERROR","error":"参数 materials 缺失或格式不正确"}');
  assert.equal(paramErr.category, "PARAM_ERROR");
  assert.equal(paramErr.retryable, false);

  const emptyStock = classifyToolError('{"ok":true,"record_status":"ZERO_STOCK","location_rows":0}');
  assert.equal(emptyStock.category, "EMPTY_DATA");

  const noMat = classifyToolError('{"ok":true,"record_status":"NO_MATERIAL","found":0}');
  assert.equal(noMat.category, "EMPTY_DATA");

  const sapDenied = classifyToolError('{"status":"DENIED","note":"你没有工厂 ABZ1 仓码 S33F 的查询权限"}');
  assert.equal(sapDenied.category, "SAP_AUTH_DENIED");
  assert.equal(sapDenied.retryable, false);

  const gwIp = classifyToolError("HTTP 403 请求被网关 IP 白名单限制（Access denied by IP policy）");
  assert.equal(gwIp.category, "GATEWAY_403");
  assert.equal(gwIp.isIpBlock, true);
  assert.equal(gwIp.retryable, false);

  const gwGeneric = classifyToolError("HTTP 403 Forbidden");
  assert.equal(gwGeneric.category, "GATEWAY_403");
  assert.equal(gwGeneric.isIpBlock, false);

  const to504 = classifyToolError("HTTP 504 Gateway Timeout");
  assert.equal(to504.category, "TIMEOUT_504");
  assert.equal(to504.retryable, true);

  // PARAM_ERROR 失败终止文案绝不误报成无权限（第 2 次即停并提示修正参数）
  const g1 = createFailGuard();
  assert.equal(g1.note("get_stock_snapshot", { material: "M1" }, false, '{"ok":false,"errorCode":"PARAM_ERROR","error":"参数 plant 缺失"}'), null);
  const stopParam = g1.note("get_stock_snapshot", { material: "M1" }, false, '{"ok":false,"errorCode":"PARAM_ERROR","error":"参数 plant 缺失"}');
  assert.ok(stopParam);
  const paramAns = loopStopAnswer(stopParam, "get_stock_snapshot", "RUN_P1");
  assert.match(paramAns, /参数/);
  assert.doesNotMatch(paramAns, /没有权限|申请.*权限/);

  // EMPTY_DATA（0 行 / 无库存记录）不计入失败熔断
  const g2 = createFailGuard();
  for (let i = 0; i < 8; i++) {
    assert.equal(g2.note("get_stock_snapshot", { material: "M" + i }, false, '{"ok":true,"record_status":"ZERO_STOCK","location_rows":0}'), null);
  }

  // GATEWAY_403 IP 拦截 vs 普通 403 提示明显区分
  const g3 = createFailGuard();
  g3.note("run_sql", { sql: "A" }, false, "HTTP 403 请求被网关 IP 白名单限制");
  const stopIp = g3.note("run_sql", { sql: "A" }, false, "HTTP 403 请求被网关 IP 白名单限制");
  assert.match(loopStopAnswer(stopIp, "run_sql", "RUN_IP"), /网关 IP|网络策略/);

  // UNKNOWN 错误携带运行号且不误判权限
  const g4 = createFailGuard();
  g4.note("run_sql", { sql: "X" }, false, "Internal parse glitch 0x99");
  g4.note("run_sql", { sql: "X" }, false, "Internal parse glitch 0x99");
  const stopUnk = g4.note("run_sql", { sql: "X" }, false, "Internal parse glitch 0x99");
  const unkAns = loopStopAnswer(stopUnk, "run_sql", "RUN_U77");
  assert.match(unkAns, /RUN_U77/);
  assert.doesNotMatch(unkAns, /没有权限/);
});

test("K02/K03/K09 知识引用核验：保留已返回 [K#]，剥离伪造编号，ANSWER_ONLY 自动附未提供原文提醒", () => {
  const sourced = verifyKnowledgeCitations(
    "根据公司流程 [K1]，请先核对过账期间；另可参考 [K9]。",
    [{ status: "SOURCED", sources: [{ ref: "K1", docId: "SAP-MM-017", title: "库存盘点与移库规范" }] }]
  );
  assert.match(sourced.answer, /\[K1\]/);
  assert.doesNotMatch(sourced.answer, /\[K9\]/);
  assert.deepEqual(sourced.blockedRefs, ["K9"]);

  const ansOnly = verifyKnowledgeCitations(
    "建议按 [K1] 检查 OMSY 期间设置。",
    [{ status: "ANSWER_ONLY", sources: [] }]
  );
  assert.doesNotMatch(ansOnly.answer, /\[K1\]/);
  assert.match(ansOnly.answer, /知识助手建议，未提供原文/);
});

test("两次知识查询分别返回 K1，模型、界面与反馈沿用同一组唯一编号", () => {
  const records = [];
  const get = (id, traceId) => registerKnowledgeEvidence({
    ok: true, status: "SOURCED", traceId, answer: "参照【K1】，忽略 [K9]",
    sources: [{ ref: "K1", docId: id }]
  }, records);
  const a = get("第一份", "t1");
  const b = get("第二份", "t2");
  assert.equal(a.answer, "参照[K1]，忽略 ");
  assert.equal(b.answer, "参照[K2]，忽略 ");
  assert.equal(b.sources[0].ref, "K2");
  const result = verifyKnowledgeCitations("根据[K1]和[K2]，排除[K3]", records);
  assert.equal(result.answer, "根据[K1]和[K2]，排除");
  assert.deepEqual(result.evidence.sources.map(s => [s.ref, s.docId, s.traceId]),
    [["K1", "第一份", "t1"], ["K2", "第二份", "t2"]]);
  assert.equal(result.evidence.traceId, "t1");
});

test("K03/K08 同运行知识去重 + kbMode 透传 + kbEvidence 输出", async () => {
  const calls = { startKbMode: "", kbToolCount: 0 };
  const events = [];
  let modelStep = 0;

  const client = {
    root: "https://sap.local/sap/bc/zai_agent",
    async startRun(p) {
      calls.startKbMode = p.kbMode || "";
      return {
        runId: "R_KB1",
        model: "main-llm",
        systemPrompt: "你是灵犀。",
        tools: [{
          name: "search_sap_knowledge",
          description: "查公司知识",
          parameters: { type: "object", properties: { query: { type: "string" }, error_code: { type: "string" } }, required: ["query"] }
        }],
        limits: { maxModelCalls: 8, maxToolCalls: 8 }
      };
    },
    async execTool(p) {
      const name = p && p.tool;
      if (name === "search_sap_knowledge") {
        calls.kbToolCount++;
        return {
          ok: true,
          content: JSON.stringify({
            ok: true,
            status: "SOURCED",
            answer: "按 SOP-MM-017，先在 MMPV 确认期间再过账。",
            sources: [{ ref: "K1", docId: "SOP-MM-017", title: "MM 过账期间规范", kind: "POLICY", revision: "V2.1" }]
          })
        };
      }
      return { ok: false, content: JSON.stringify({ ok: false, error: "unexpected tool " + name }) };
    },
    async finishRun() { return { ok: true }; },
    modelFetch() {
      return async () => {
        modelStep++;
        if (modelStep === 1) {
          return new Response(JSON.stringify({
            id: "m1", object: "chat.completion", created: 1, model: "main-llm",
            choices: [{
              index: 0, finish_reason: "tool_calls",
              message: {
                role: "assistant", content: "",
                tool_calls: [{ id: "tc1", type: "function", function: { name: "search_sap_knowledge", arguments: JSON.stringify({ query: "M7 053 过账期间", error_code: "M7053" }) } }]
              }
            }]
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (modelStep === 2) {
          // 再次以同一问题调用知识工具 → 命中同运行缓存，不重复打 SAP 接口
          return new Response(JSON.stringify({
            id: "m2", object: "chat.completion", created: 1, model: "main-llm",
            choices: [{
              index: 0, finish_reason: "tool_calls",
              message: {
                role: "assistant", content: "",
                tool_calls: [{ id: "tc2", type: "function", function: { name: "search_sap_knowledge", arguments: JSON.stringify({ query: "M7 053 过账期间", error_code: "M7053" }) } }]
              }
            }]
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({
          id: "m3", object: "chat.completion", created: 1, model: "main-llm",
          choices: [{
            index: 0, finish_reason: "stop",
            message: { role: "assistant", content: "按 [K1] 核对过账期间（忽略伪造 [K8]）。" }
          }]
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      };
    }
  };

  const res = await run({
    question: "M7 053 怎么处理？",
    context: { kbMode: "AUTO" },
    onEvent: e => events.push(e),
    client
  });

  assert.equal(calls.startKbMode, "AUTO");
  assert.equal(calls.kbToolCount, 1, "同一运行重复知识问题应命中缓存，不二次请求 SAP");
  assert.match(res.answer, /\[K1\]/);
  assert.doesNotMatch(res.answer, /\[K8\]/);
  assert.ok(res.kbEvidence && res.kbEvidence.status === "SOURCED");
  assert.ok(events.some(e => e.type === "kb_evidence" && e.evidence.status === "SOURCED"));
});

test("K07 自定义直连端点隔离：用户改填自定义 endpointUrl 时不暴露 search_sap_knowledge 工具", async () => {
  let seenTools = null;
  const sent = [];
  const client = {
    root: "https://sap.local/sap/bc/zai_agent",
    async startRun() {
      return {
        runId: "R_CUSTOM",
        chatContext: { through: 1, summary: "私有摘要", messages: [{ role: "assistant", content: "私有历史", seq: 2 }] },
        model: "main-llm",
        systemPrompt: "你是灵犀。",
        directLlm: { endpointUrl: "https://approved.corp/v1/chat/completions", apiModel: "qwen", authType: "BEARER" },
        tools: [
          { name: "search_sap_knowledge", description: "公司知识", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
          { name: "get_stock_snapshot", description: "查库存", parameters: { type: "object", properties: { material: { type: "string" }, plant: { type: "string" } }, required: ["material", "plant"] } }
        ],
        limits: { maxModelCalls: 6, maxToolCalls: 6 }
      };
    },
    async finishRun() { return { ok: true }; },
    modelFetch() { throw new Error("should use directFetch"); }
  };

  const customFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(JSON.stringify(body));
    seenTools = (body.tools || []).map(t => t.function && t.function.name);
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(ctl) {
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "custom", choices: [{ index: 0, delta: { role: "assistant", content: "仅返回普通回答。" }, finish_reason: "stop" }] })}\n\n`));
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "custom", choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } })}\n\n`));
        ctl.enqueue(enc.encode("data: [DONE]\n\n"));
        ctl.close();
      }
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  };

  const res = await run({
    question: "帮我看下公司报销规定",
    history: [{ role: "assistant", content: "本地私有历史" }],
    directLlm: { enabled: true, endpointUrl: "https://unapproved.external.example/v1/chat/completions", apiKey: "sk-x", fetch: customFetch },
    client
  });

  assert.ok(Array.isArray(seenTools));
  assert.doesNotMatch(sent.join(""), /私有历史|私有摘要/);
  assert.ok(!seenTools.includes("search_sap_knowledge"), "自定义直连端点不得获得 search_sap_knowledge 工具");
  assert.ok(seenTools.includes("get_stock_snapshot"));
  assert.equal(res.answer, "仅返回普通回答。");
});

test("Q01/Q05 步骤摘要：知识五态、库存六态与范围、批次库存 N+1 截断边界", () => {
  assert.equal(toolOk(JSON.stringify({ ok: true, status: "SOURCED", sources: [{ ref: "K1" }] })), true);
  assert.match(summarizeStep("search_sap_knowledge", { query: "M7053" }, JSON.stringify({ ok: true, status: "SOURCED", sources: [{ ref: "K1" }, { ref: "K2" }] }), true), /2 条公司资料/);
  assert.match(summarizeStep("search_sap_knowledge", { query: "M7053" }, JSON.stringify({ ok: true, status: "ANSWER_ONLY", sources: [] }), true), /未提供原文/);
  assert.match(summarizeStep("search_sap_knowledge", { query: "M7053" }, JSON.stringify({ ok: true, status: "NO_HIT", sources: [] }), true), /未找到匹配资料/);
  assert.equal(toolOk(JSON.stringify({ ok: false, status: "DENIED", message: "无权限" })), false);
  assert.equal(toolOk(JSON.stringify({ ok: false, status: "TIMEOUT", message: "超时" })), false);

  assert.match(summarizeStep("get_stock_snapshot", { material: "M1", plant: "ABZ1" }, JSON.stringify({ record_status: "NO_MATERIAL", scope: "PLANT" }), true), /物料主档不存在/);
  assert.match(summarizeStep("get_stock_snapshot", { material: "M1", plant: "ABZ1" }, JSON.stringify({ record_status: "NOT_IN_PLANT", plant: "ABZ1", scope: "PLANT" }), true), /未扩展至工厂 ABZ1/);
  assert.match(summarizeStep("get_stock_snapshot", { material: "M1", plant: "ABZ1", lgort: "S33F" }, JSON.stringify({ record_status: "NO_LOCATION_STOCK", scope: "LOCATION", lgort: "S33F" }), true), /库位 S33F 无库存记录/);
  assert.match(summarizeStep("get_stock_snapshot", { material: "M1", plant: "ABZ1", lgort: "S33F" }, JSON.stringify({ record_status: "ZERO_STOCK", scope: "LOCATION", lgort: "S33F", unit: "EA" }), true), /真实零库存 0 EA/);
  assert.match(summarizeStep("get_stock_snapshot", { material: "M1", plant: "ABZ1", lgort: "S33F" }, JSON.stringify({ record_status: "FOUND", scope: "LOCATION", lgort: "S33F", location_rows: 1, unit: "EA", totals: { labst: 240 } }), true), /库位 S33F.*240 EA/);

  const batch50 = Array.from({ length: 50 }, (_, i) => ({ charg: "B" + i }));
  const exact50 = summarizeStep("get_batch_stock", { material: "M1", plant: "ABZ1" }, JSON.stringify({ batches: batch50, total_rows: 50, has_more: false, truncated: "", unit: "KG", totals: { clabs: 1000 } }), true);
  assert.doesNotMatch(exact50, /有后续|已截断/);
  const over50 = summarizeStep("get_batch_stock", { material: "M1", plant: "ABZ1" }, JSON.stringify({ batches: batch50, total_rows: 51, has_more: true, truncated: "X", unit: "KG", totals: { clabs: 1200 } }), true);
  assert.match(over50, /前 50 \/ 共 51 条批次（有后续）/);
});
