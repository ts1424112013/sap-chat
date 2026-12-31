/**
 * 灵犀 SAP Agent 服务（SICF /sap/bc/zai_agent，处理类 ZCL_AI_AGENT_HTTP）的浏览器端调用。
 *
 * 约定（与 ABAP 端一致，见 功能计划书/Deep Agents浏览器接入/02 §5.1）：
 *   POST {base}/run/start         { sessionId, scene, modelId, question, think }
 *        → { runId, model, tools:[{name,description,parameters}], limits, systemPrompt, lastResultFilter?:{resultId,filters} }
 *   POST {base}/chat/completions  OpenAI 兼容；头 X-Lingxi-Run 指明运行号；SAP 用自己的模型配置转发
 *   POST {base}/tools/exec        { runId, tool, args, requestId } → { ok, content, message, display?, querySeq? }
 *   POST {base}/run/finish        { runId, status, answer, skillsUsed, steps }（steps = 精简过程记录）
 *   POST {base}/run/steps         { sessionId } → { runs: [{ msgSeq, steps }] }
 *   POST {base}/results/export    { runId, resultId, filtersJson? } 或 { runId, querySeq }
 *        → { ok, label, rows, columns, csv, truncated, filtered, querySeq? }
 *   POST {base}/tools/audit       ADT 调用前 { runId, tool, target } → { ok, seq }（计入工具次数，超限 429）；
 *                                 调用后 { runId, seq, status, ms, rows } → { ok }
 *   /run/start 回 adt:true 时引擎挂上 adt_* 工具，浏览器直接调同主机的 /sap/bc/adt（用户自己的权限）
 *   /tools/exec 的结果可带 card（报表参数卡：taskId / taskModule / taskStatus / needsInput / pendingParamsJson / answer），
 *   引擎拿到后立刻结束本次运行，由界面显示参数卡
 *
 * 同源、沿用 SAP 登录 Cookie；每个请求都带 X-Lingxi-Agent 头（SAP 端据此 + Origin 防跨站）。
 * 浏览器不持有模型密钥；模型 SDK 加的 Authorization（Bearer）一律去掉，避免 ICF 把它当登录凭据；
 * 只有调用方显式给的 Basic 头（本地开发经代理）才带上。
 */

export class SapAgentError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "SapAgentError";
    this.status = status;
    this.body = body;
  }
}

/** 从页面地址带上 sap-client / sap-language，与 OData 请求保持同一个 client */
function sapQuery() {
  try {
    const q = new URLSearchParams(window.location.search);
    const out = new URLSearchParams();
    for (const k of ["sap-client", "sap-language"]) if (q.get(k)) out.set(k, q.get(k));
    const s = out.toString();
    return s ? "?" + s : "";
  } catch (e) { return ""; }
}

function gatewayErrorText(status, text) {
  if (status === 504) return "模型或网关响应超时（HTTP 504），当前查询数据量可能较大，请缩小范围或关闭「深度思考」后重试";
  if (status === 403) {
    if (/\b(?:ip|whitelist|allowlist)\b|白名单|来源被拒|来源.*限制/i.test(text || "")) {
      return "模型网关返回 HTTP 403（请求来源 IP 受限），请切回已批准的 SAP 转发路径或联系管理员核对白名单";
    }
    return "模型网关或接口返回 HTTP 403（访问被拒），请按实际接口配置和权限核查";
  }
  if (status === 502 || status === 503) return `网关或模型服务暂不可用（HTTP ${status}），请稍后重试`;
  if (/^\s*<(?:!doctype|html)/i.test(text || "")) return `SAP 或代理返回了网页错误（HTTP ${status}），请稍后重试或联系管理员核对网关日志`;
  return `SAP 返回 ${status}`;
}

export function createSapClient({ base = "/sap/bc/zai_agent", origin, timeoutMs = 300000, authHeader = "" } = {}) {
  // 只接受 Basic（本地开发经代理时灵犀自己的登录头）；模型 SDK 自带的 Bearer 一律丢弃
  const basic = /^Basic\s+\S+$/.test(authHeader || "") ? authHeader : "";
  const root = (origin || window.location.origin) + base.replace(/\/+$/, "");
  const qs = sapQuery();

  function headers(runId, extra) {
    const h = new Headers(extra || {});
    h.delete("authorization");
    if (basic) h.set("Authorization", basic);
    h.set("X-Lingxi-Agent", "1");
    h.set("X-Requested-With", "XMLHttpRequest");
    if (runId) h.set("X-Lingxi-Run", runId);
    return h;
  }

  async function post(path, body, { runId, signal, okFalseThrows = true, keepalive = false } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(new Error("timeout")), timeoutMs);
    if (signal) signal.addEventListener("abort", () => ctl.abort(signal.reason), { once: true });
    let res;
    try {
      res = await fetch(root + path + qs, {
        method: "POST",
        credentials: "same-origin",
        headers: headers(runId, { "Content-Type": "application/json" }),
        body: JSON.stringify(body || {}),
        signal: ctl.signal,
        keepalive   // 11.11 #04：页面关闭 / 刷新时也要把收尾发出去（请求体须小于 64KB）
      });
    } finally { clearTimeout(t); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON（如 ICF 错误页） */ }
    if (!res.ok) {
      const msg = (data && (data.message || (data.error && data.error.message))) || gatewayErrorText(res.status, text);
      throw new SapAgentError(msg, res.status, data || text.slice(0, 500));
    }
    // 工具执行的 ok:false 是给模型看的失败原因（参数被拒等），不终止运行
    if (okFalseThrows && data && data.ok === false && data.message) throw new SapAgentError(data.message, res.status, data);
    return data;
  }

  /** 给 ChatOpenAI 用的 fetch：只允许打到本服务，补头、去 Authorization */
  function modelFetch(runId) {
    return async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(root)) throw new SapAgentError("模型请求只能发往 SAP Agent 服务", 0);
      const u = url.includes("?") || !qs ? url : url + qs;
      const res = await fetch(u, { ...init, credentials: "same-origin", headers: headers(runId, init.headers) });
      if (res.ok) return res;
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON（如 504 网关 HTML 页） */ }
      if (data && data.error && data.error.message) {
        return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
      }
      const message = (data && data.message) || gatewayErrorText(res.status, text);
      return new Response(JSON.stringify({ error: { message, type: "gateway_error" } }), {
        status: res.status,
        headers: { "Content-Type": "application/json" }
      });
    };
  }

  /**
   * ADT 请求（/sap/bc/adt/…，同主机）：带登录 Cookie 和 sap-client / sap-language；不带灵犀的自定义头。
   * 地址白名单在 adt-client.js 里校验，这里只再确认前缀。
   */
  const adtOrigin = origin || window.location.origin;
  function adtFetch(path, init = {}) {
    if (!String(path).startsWith("/sap/bc/adt/")) return Promise.reject(new SapAgentError("ADT 地址不合法", 0));
    const extra = qs ? (path.includes("?") ? "&" : "?") + qs.slice(1) : "";
    const h = new Headers(init.headers || {});
    h.delete("authorization");
    if (basic) h.set("Authorization", basic);
    return fetch(adtOrigin + path + extra, { ...init, credentials: "same-origin", headers: h });
  }

  return {
    root,
    adtFetch,
    /** ADT 调用报备 / 回填结果：{ runId, tool, target } → { ok, seq }；{ runId, seq, status, ms, rows } → { ok } */
    auditAdt: (p, o) => post("/tools/audit", p, { ...o, runId: p.runId, okFalseThrows: false }),
    startRun: (p, o) => post("/run/start", p, o),
    execTool: (p, o) => post("/tools/exec", p, { ...o, runId: p.runId, okFalseThrows: false }),
    finishRun: (p, o) => post("/run/finish", p, { ...o, runId: p.runId }),
    exportResult: (p, o) => post("/results/export", p, { ...o, runId: p.runId }),
    /** 会话里新引擎各轮的精简过程记录（刷新 / 重开会话时画回来）→ { runs: [{ msgSeq, steps }] } */
    getSteps: (p, o) => post("/run/steps", p, o),
    /** 公司知识服务能力、显式问答与匿名反馈 */
    kbConfig: (o) => post("/knowledge/config", {}, o),
    kbAsk: (p, o) => post("/knowledge/ask", p, { ...o, okFalseThrows: false }),
    kbFeedback: (p, o) => post("/knowledge/feedback", p, o),
    modelFetch
  };
}
