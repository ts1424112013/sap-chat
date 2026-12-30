import test from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/index.js";
import { summarizeStep, mainArg } from "../src/step-summary.js";

const call = (name, args) => ({ name, arguments: JSON.stringify(args) });
const source = (args = {}) => call("read_program_source", { name: "ZRSD_IDP_0077", ...args });
const sql = (statement, purpose) => call("run_sql", { sql: statement, purpose });
const describe = table => call("describe_table", { table });
const hasSql = body => body.tools?.some(t => t.function.name === "run_sql");

async function simulate(turns, execute, onEvent) {
  const requests = [], actions = [];
  const tools = ["run_sql", "read_program_source", "describe_table"].map(name => ({
    name, parameters: { type: "object", properties: {}, additionalProperties: true }
  }));
  const client = {
    root: "https://sap.invalid",
    startRun: async () => ({ runId: "TEST", model: "mock", tools }),
    execTool: async req => { actions.push(req); return execute(req, actions.length); },
    modelFetch: () => async (_url, init) => {
      const turn = turns[requests.length];
      requests.push(JSON.parse(init.body));
      if (turn === 504) return new Response("timeout", { status: 504 });
      const message = Array.isArray(turn)
        ? { role: "assistant", content: "", tool_calls: turn.map((fn, i) => ({
          type: "function", id: "call_" + requests.length + "_" + i, function: fn
        })) }
        : { role: "assistant", content: turn || "已整理已有结果" };
      return Response.json({ choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] });
    },
    finishRun: async () => {}
  };
  const result = await run({ question: "核对程序和各工厂料号", client, onEvent });
  return { result, requests, actions, ends: result.trace.filter(e => e.type === "tool_end") };
}

test("740 行源码按实际范围显示，同页与同表只取一次，翻页和关键词不被吞掉", async () => {
  const turns = [
    [source(), source({ name: "zrsd_idp_0077", start_line: "1" }), describe("MARC"), describe("marc")],
    [source({ start_line: "401" }), source({ keyword: "SELECT" }), source()]
  ];
  const read = ({ tool, args }) => {
    if (tool === "describe_table") return { ok: true, content: '{"ok":true,"table":"MARC","field_count":65}' };
    const start = Number(args.start_line || 1);
    return { ok: true, content: JSON.stringify({ ok: true, total_lines: 740, ...(args.keyword
      ? { hits: 7, keyword: args.keyword } : { start_line: start, end_line: Math.min(740, start + 399) }) }) };
  };
  const { ends, actions } = await simulate(turns, read);
  assert.equal(actions.length, 4);
  assert.equal(ends.filter(e => e.reused).length, 3);
  assert.match(ends.find(e => e.id === "call_1_0").summary, /1–400 行（共 740 行）/);
  assert.match(ends.find(e => e.id === "call_2_0").summary, /401–740/);
  assert.match(ends.find(e => e.id === "call_2_1").summary, /命中 7 处/);
  assert.match(ends.find(e => e.id === "call_2_2").summary, /复用本轮结果/);
  assert.match(mainArg("read_program_source", { name: "Z1", keyword: "MARC" }), /Z1.*MARC/);
  assert.equal((await simulate([[source()]], read)).actions.length, 1);
});

test("失败不复用，同 SQL 并发只扣一次且沿用原表号，字符串常量不同必须重查", async () => {
  const a = "SELECT MATNR FROM MARC WHERE WERKS = 'a'";
  const b = a.replace("'a'", "'A'");
  const { actions, result, requests } = await simulate([
    [sql(a)], [sql(a, "查物料"), sql(a, "核对")], [sql(b)], "明细\n[[结果表:D1,D2]]"
  ], (_req, n) => n === 1 ? { ok: true, content: '{"ok":false,"error":"需要修改"}' } : {
    ok: true, content: '{"ok":true,"sql_remaining":5}', datasets: [{ columns: [{ name: "MATNR" }], rows: [[n]] }]
  });
  assert.equal(actions.length, 3);
  assert.equal(result.datasets.length, 2);
  assert.deepEqual(result.datasets.map(d => d.rows[0][0]), [2, 3]);
  assert.equal(requests[2].messages.filter(m => m.role === "tool" && /结果表编号：D1/.test(m.content)).length, 2);
});

test("SQL 用完后只撤下 run_sql，仍能查表结构和引用最后一次结果", async () => {
  const { requests, result } = await simulate([[sql("SELECT MATNR FROM MARC")], [describe("MARA")], "已核对\n[[结果表:D1]]"],
    ({ tool }) => tool === "run_sql" ? {
      ok: true, content: '{"ok":true,"sql_remaining":0,"dataset":[{"total_rows":5}]}',
      datasets: [{ columns: [{ name: "MATNR" }], rows: [["M1"]] }]
    } : { ok: true, content: '{"ok":true}' });
  assert.ok(hasSql(requests[0]));
  assert.ok(!hasSql(requests[1]) && !hasSql(requests[2]));
  assert.ok(requests[1].tools.some(t => t.function.name === "describe_table"));
  assert.equal(result.datasets[0].rows[0][0], "M1");
  assert.match(result.trace.find(e => e.type === "tool_end").summary, /SQL 剩余 0 次/);
  assert.equal(result.answer, "已核对");
});

test("旧 SAP 的次数拒绝也触发收尾，步骤摘要不展示 JSON 和内部提示", async () => {
  const error = "已达本次运行的 SQL 执行次数上限, 请基于已有结果回答";
  const { requests, ends } = await simulate([[sql("SELECT MATNR FROM MARC")]], () => ({
    ok: true, content: JSON.stringify({ ok: false, error })
  }));
  assert.ok(!hasSql(requests[1]));
  assert.equal(ends[0].summary, error);
  assert.equal(summarizeStep("run_sql", {}, "工具执行失败：拒绝\n内部提示", false), "拒绝");
});

test("同一批并发 SQL 同时耗尽次数时，保留最后成功的结果供模型收尾", async () => {
  const { requests, result } = await simulate([
    [sql("SELECT A FROM MARC"), sql("SELECT B FROM MARC"), sql("SELECT C FROM MARC")],
    "已有证据，另外两项尚未核实\n[[结果表:D1]]"
  ], (_, i) => i === 1 ? {
    ok: true, content: '{"ok":true,"sql_remaining":0}', datasets: [{ columns: [{ name: "A" }], rows: [["X"]] }]
  } : { ok: true, content: '{"ok":false,"error":"已达本次运行的 SQL 执行次数上限"}' });
  assert.equal(requests.length, 2);
  assert.equal(result.datasets[0].rows[0][0], "X");
  assert.match(result.answer, /尚未核实/);
});

test("两次独立的网关超时各补发当前请求，工具不重跑", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { requests, actions, result } = await simulate([504, [source()], 504, "完成"],
    () => ({ ok: true, content: "REPORT ZTEST." }),
    e => { if (e.type === "model_retry") queueMicrotask(() => t.mock.timers.tick(1000)); });
  assert.equal(result.answer, "完成");
  assert.equal(actions.length, 1);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[2], requests[3]);
});
