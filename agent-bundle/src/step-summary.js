/**
 * 每一步工具的「一句话结果」—— 不花模型时间，按工具名和返回内容生成（界面改版方案 V1.1 §3）。
 * 取不到结构化信息时退回「返回 N 字」。
 */

function parse(text) {
  const t = String(text || "").trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return null;
  try { return JSON.parse(t); } catch (e) {
    // SAP 裁剪过的 JSON 不完整：只取开头几个数字字段
    const o = {};
    for (const k of ["total", "count", "total_rows", "rows_sent", "field_count", "rows_matched", "returned", "total_lines", "start_line", "end_line", "hits"]) {
      const m = new RegExp(`"${k}"\\s*:\\s*(\\d+)`).exec(t);
      if (m) o[k] = Number(m[1]);
    }
    const tb = /"table"\s*:\s*"([^"]+)"/.exec(t);
    if (tb) o.table = tb[1];
    const ds = /"desc"\s*:\s*"([^"]*)"/.exec(t);
    if (ds) o.desc = ds[1];
    return Object.keys(o).length ? o : null;
  }
}

const n = v => Number(v || 0).toLocaleString("zh-CN");
const cut = (s, k = 60) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > k ? s.slice(0, k) + "…" : s; };

/** 数据集数组里第一个的行数说明 */
function dsText(arr) {
  const d = Array.isArray(arr) ? arr[0] : arr;
  if (!d || typeof d !== "object") return "";
  if (d.status && d.status !== "OK") return "查询失败：" + cut(d.error, 80);
  const total = d.total_rows != null ? d.total_rows : (d.rows ? d.rows.length : null);
  if (total == null) return "";
  let s = `查到 ${n(total)} 行`;
  if (d.rows_sent != null && d.rows_sent < total) s += `（给模型看了 ${n(d.rows_sent)} 行）`;
  return s;
}

/** 分组结果的前几组：「已下达 210、部分报工 86、待收货 30」 */
function topGroups(o) {
  const ds = o && (o.dataset || (Array.isArray(o.datasets) ? o.datasets[0] : null));
  if (!ds || !Array.isArray(ds.rows) || !ds.rows.length || !Array.isArray(ds.columns) || ds.columns.length < 2) return "";
  const iNum = ds.columns.findIndex((c, i) => i > 0 && c && c.numeric);
  if (iNum < 0) return "";
  return ds.rows.slice(0, 3).map(r => `${cut(r[0], 16)} ${n(r[iNum])}`).join("、");
}

/**
 * 一步工具算不算成功（11.11 #03）：除了「工具执行失败」/ Error 开头，SAP 工具回 {"ok":false,…} 也算失败
 * （以前读源码「对象不存在」照样打绿勾）
 */
export function toolOk(text, status) {
  const t = String(text || "").trim();
  if (status === "error" || /^(Error|工具执行失败)/.test(t)) return false;
  if (/^\{\s*"ok"\s*:\s*false\b/.test(t)) return false;
  if (/^\{\s*"status"\s*:\s*"(?:DENIED|ERROR|TIMEOUT)"/i.test(t)) return false;
  if (/"errorCode"\s*:\s*"(?:KB_DENIED|KB_DISABLED|KB_TIMEOUT|KB_ERROR|KB_MAX_CALLS|INVALID_QUERY|QUERY_TOO_LONG|INVALID_PARAM)"/i.test(t)) return false;
  return true;
}

export function summarizeStep(tool, args, text, ok) {
  const a = args || {};
  const t = String(text || "");
  if (!ok) {
    // 额外的重试指引留给模型，时间线只显示实际错误。
    const first = t.split("\n")[0].replace(/^(工具执行失败：|Error:\s*)/, "");
    const error = parse(first);
    const failed = Array.isArray(error?.dataset) ? error.dataset[0] : error?.dataset;
    return cut(error?.error || error?.message || error?.note || failed?.error || first, 100) || "失败";
  }
  const o = parse(t);
  if (o && (o.ok === false || o.status === "DENIED" || o.status === "ERROR" || o.status === "TIMEOUT")) {
    return cut(o.error || o.message || o.note || "失败", 100);
  }
  switch (tool) {
    case "search_sap_knowledge":
      if (o && o.status) {
        const st = String(o.status).toUpperCase();
        if (st === "SOURCED") {
          const cnt = Array.isArray(o.sources) ? o.sources.length : 0;
          return cnt > 0 ? `命中 ${n(cnt)} 条公司资料` : "命中公司资料";
        }
        if (st === "ANSWER_ONLY") return "知识助手建议（未提供原文）";
        if (st === "NO_HIT") return "未找到匹配资料";
        return cut(o.message || "公司知识暂不可用", 80);
      }
      break;
    case "resolve_material":
      if (o && o.found != null) {
        if (!o.found) return "未找到匹配料号";
        if (o.found === 1 && Array.isArray(o.materials) && o.materials[0]?.matnr) {
          const m = o.materials[0];
          return `匹配 ${m.matnr}${m.mtart ? "（" + m.mtart + "）" : ""}`;
        }
        return `找到 ${n(o.found)} 个候选料号`;
      }
      break;
    case "get_stock_snapshot":
      if (o) {
        const rs = String(o.recordStatus || o.record_status || "").toUpperCase();
        const lg = o.lgort ? String(o.lgort) : "";
        const u = o.unit ? " " + o.unit : "";
        if (rs === "NO_MATERIAL") return "物料主档不存在（MARA 无记录）";
        if (rs === "NOT_IN_PLANT") return `未扩展至工厂 ${o.plant || ""}（MARC 无记录）`;
        if (rs === "NO_LOCATION_STOCK") return lg ? `库位 ${lg} 无库存记录` : "无库存记录";
        if (rs === "ZERO_STOCK") return `${lg ? "库位 " + lg : n(o.location_rows ?? o.locationRows) + " 个库位"}，真实零库存 0${u}`;
        const rows = o.location_rows != null ? o.location_rows : o.locationRows;
        if (rows != null) {
          if (!rows) return lg ? `库位 ${lg} 无库存记录` : "无库存记录";
          if (o.scope === "LOCATION" && lg) return `库位 ${lg}，非限制 ${n(o.totals?.labst)}${u}`;
          if (o.scope === "AUTHORIZED_LOCATIONS") return `已授权 ${n(rows)} 个库位，非限制 ${n(o.totals?.labst)}${u}`;
          return `${n(rows)} 个库位，非限制 ${n(o.totals?.labst)}${u}`;
        }
      }
      break;
    case "get_daily_movement":
      if (o && Array.isArray(o.movements)) {
        const sc = o.scope === "LOCATION" && o.lgort ? `库位 ${o.lgort} · ` : "";
        return o.movements.length ? `${sc}${n(o.movements.length)} 组收发` : `${sc}当日无收发`;
      }
      break;
    case "get_batch_stock":
      if (o && Array.isArray(o.batches)) {
        if (!o.batches.length) return o.lgort ? `库位 ${o.lgort} 无批次库存` : "无批次库存";
        const tot = o.totalRows != null ? o.totalRows : o.total_rows;
        const more = o.hasMore === true || o.has_more === true || o.truncated === "X";
        if (tot != null && more) return `前 ${n(o.batches.length)} / 共 ${n(tot)} 条批次（有后续）`;
        return `${n(o.batches.length)} 条批次`;
      }
      break;
    case "search_tables":
      if (o && Array.isArray(o.tables)) {
        const names = o.tables.slice(0, 3).map(x => x && (x.name || x.tabname || x.TABNAME)).filter(Boolean);
        return `找到 ${n(o.count != null ? o.count : o.tables.length)} 张表${names.length ? "：" + names.join("、") + (o.tables.length > 3 ? " 等" : "") : ""}`;
      }
      break;
    case "describe_table":
      if (o && o.table) return `${o.table}${o.desc ? " " + o.desc : ""}，${n(o.field_count)} 个字段`;
      break;
    case "run_sql":
    case "sap_data_analysis":
    case "call_function":
      if (o) {
        const s = dsText(o.dataset || o.datasets);
        if (s) return s + (o.name ? `（${cut(o.name, 30)}）` : "") +
          (tool === "run_sql" && Number.isInteger(o.sql_remaining) ? " · SQL 剩余 " + o.sql_remaining + " 次" : "");
      }
      break;
    case "query_result":
    case "lookup_by_result": {
      if (o) {
        const g = topGroups(o);
        const tot = o.total != null ? o.total : null;
        if (g) return `${tot != null ? n(tot) + " 组：" : ""}${g}${tot > 3 ? " …" : ""}`;
        if (tot != null) return `符合条件 ${n(tot)} 行${o.returned != null ? "，返回 " + n(o.returned) + " 行" : ""}`;
      }
      break;
    }
    case "list_results":
      if (o && Array.isArray(o.results)) {
        if (!o.results.length) return "本会话还没有报表结果";
        const f = o.results[0];
        return `找到 ${o.results.length} 份：${cut(f.label, 24)}${f.report ? "（" + f.report + "）" : ""}${f.rows != null ? "，" + n(f.rows) + " 行" : ""}${o.results.length > 1 ? " 等" : ""}`;
      }
      break;
    case "read_result": {
      const m = /共\s*([\d,]+)\s*行/.exec(t);
      if (m) return `结果概况：共 ${m[1]} 行`;
      break;
    }
    case "read_file": {
      if (/^Error/.test(t)) return cut(t, 100);
      const lines = t.split("\n").length;
      const m = /共\s*(\d+)\s*行|totalLines["\s:]+(\d+)/.exec(t);
      return `读了 ${n(lines)} 行${m ? `（共 ${n(m[1] || m[2])} 行）` : ""}`;
    }
    case "ls":
    case "glob": {
      if (/^Error/.test(t)) return cut(t, 100);
      // 「No files found in /」是空目录，不算一项
      const aL = t.split("\n").filter(l => l.trim() && !/^No files found/.test(l));
      if (!aL.length) return "空";
      if (tool === "glob") return `${n(aL.length)} 项`;
      // ls：文件夹和文件分开数，和回答里的说法对得上
      const nDir = aL.filter(l => /\(directory\)\s*$/.test(l)).length;
      const nFile = aL.length - nDir;
      return [nDir ? `${n(nDir)} 个文件夹` : "", nFile ? `${n(nFile)} 个文件` : ""].filter(Boolean).join("、");
    }
    case "grep": {
      const k = t.split("\n").filter(l => /:\d+:/.test(l) || /^\s*\d+:/.test(l)).length;
      return k ? `${n(k)} 处匹配` : (/no matches|未找到|No matches/i.test(t) ? "没有匹配" : cut(t, 60));
    }
    case "write_file":
      return /Successfully|已/.test(t) ? `已写入 ${cut(a.file_path || a.path, 50)}` : cut(t, 80);
    case "edit_file":
      return /Successfully|已/.test(t) ? `已修改 ${cut(a.file_path || a.path, 50)}` : cut(t, 80);
    case "delete_file":
      return /^已删除/.test(t) ? `已删除 ${cut(a.file_path, 50)}` : cut(t, 80);
    case "save_result_to_folder":
    case "create_excel_file":
    case "create_word_file":
      return cut(t, 100);
    case "task":
      return "子任务完成：" + cut(t, 60);
    case "abap_check": {   // 11.10 #13：SAP 语法检查（只查不存）
      const ok = /"passed"\s*:\s*true/.test(t);
      if (ok) { const m = /"lines"\s*:\s*(\d+)/.exec(t); return `语法检查通过${m ? `（${n(m[1])} 行）` : ""}`; }
      const m = /"line"\s*:\s*(\d+)[\s\S]*?"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t);
      if (m) return cut(`第 ${m[1]} 行：${m[2].replace(/\\"/g, '"')}`, 80);
      const e = /"error"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t);
      return cut(e ? e[1] : t, 80);
    }
    case "read_program_source": {
      if (o?.hits != null) return "搜索源码，命中 " + n(o.hits) + " 处" + (o.more_hits ? "（仅展示部分）" : "");
      if (o?.start_line && o?.end_line) {
        return "读了第 " + n(o.start_line) + "–" + n(o.end_line) + " 行" +
          (o.total_lines ? "（共 " + n(o.total_lines) + " 行）" : "") + (o.source_truncated ? "，来源有截断" : "");
      }
      const m = /"total_lines"\s*:\s*(\d+)|共\s*(\d+)\s*行/.exec(t);
      return m ? `读了源码（共 ${n(m[1] || m[2])} 行）` : `读了源码（${n(t.length)} 字）`;
    }
    default:
      break;
  }
  if (/^adt_/.test(tool)) {
    let m;
    switch (tool) {
      case "adt_search": m = /找到 (\d+) 个对象/.exec(t); return m ? `找到 ${n(m[1])} 个对象` : cut(t, 60);
      case "adt_read_source":
        m = /命中 (\d+) 处/.exec(t); if (m) return `「${cut(a.keyword, 20)}」命中 ${n(m[1])} 处`;
        m = /共 (\d+) 行，第 (\d+)–(\d+) 行/.exec(t); if (m) return `读了第 ${m[2]}–${m[3]} 行（共 ${n(m[1])} 行）`;
        return cut(t.split("\n")[0], 60);
      case "adt_structure": m = /结构（(\d+) 项）/.exec(t); return m ? `${n(m[1])} 项` : cut(t, 60);
      case "adt_where_used": m = /共 (\d+) 个/.exec(t); return m ? `被 ${n(m[1])} 个对象使用` : cut(t, 60);
      case "adt_package": m = /共 (\d+) 个对象/.exec(t); return m ? `${n(m[1])} 个对象` : cut(t, 60);
      case "adt_run_sql": m = /：共 (\d+) 行/.exec(t); return m ? `${n(m[1])} 行` : cut(t, 60);
      case "adt_syntax_check": m = /错误 (\d+) 个，警告 \/ 提示 (\d+) 个/.exec(t);
        return m ? `错误 ${m[1]} 个，警告 ${m[2]} 个` : (/通过/.test(t) ? "语法检查通过" : cut(t, 60));
      default: return cut(t, 60);
    }
  }
  if (o && (o.total != null || o.count != null)) return `共 ${n(o.total != null ? o.total : o.count)} 条`;
  return `返回 ${n(t.length)} 字`;
}

/** 工具行上显示的主要参数（一个，过长截断） */
export function mainArg(tool, args) {
  const a = args || {};
  if (tool === "search_sap_knowledge") {
    return cut([a.module, a.error_code, a.query].filter(Boolean).join(" · "), 80);
  }
  if (tool === "resolve_material") {
    return cut([a.material_hint, a.plant].filter(Boolean).join(" · "), 80);
  }
  if (tool === "get_stock_snapshot" || tool === "get_daily_movement" || tool === "get_batch_stock") {
    return cut([a.material, a.plant, a.lgort, a.posting_date].filter(Boolean).join(" · "), 80);
  }
  if (tool === "read_program_source") {
    return cut((a.name || "") + (a.keyword ? " · 搜索「" + a.keyword + "」" : a.start_line > 1 ? " · 第 " + a.start_line + " 行起" : ""), 80);
  }
  if (/^adt_/.test(tool)) {
    if (tool === "adt_run_sql") return cut(a.purpose || String(a.sql || "").replace(/\s+/g, " "), 80);
    const obj = a.object || a.query || a.package || "";
    return cut(obj + (a.keyword ? " · " + a.keyword : a.start_line > 1 ? " · 第 " + a.start_line + " 行起" : ""), 80);
  }
  const v = a.file_path || a.path || a.pattern || a.keyword || a.table || a.tabname || a.tcode ||
    a.purpose || a.name || a.description || a.result_id || a.function || "";
  return cut(typeof v === "string" ? v : JSON.stringify(v), 80);
}
