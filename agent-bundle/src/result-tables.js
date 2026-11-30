const REF_LINE = /\n\n可展示的结果表编号：[A-Z0-9, ]+$/;
const SELECTION_LINE = /^[ \t]*\[\[结果表[:：][ \t]*(D\d+(?:[ \t]*[,，、][ \t]*D\d+)*)[ \t]*\]\][ \t]*\r?$/gm;

export function withTableRefs(text, ids, tables) {
  if (!ids.length) return text;
  const bad = [];
  if (tables) {
    for (const id of ids) {
      const d = tables.get(id);
      if (d && (d.truncated || Number(d.total_rows) > d.rows.length)) {
        const detail = Number(d.total_rows) > d.rows.length ? `已存 ${d.rows.length} / 共 ${d.total_rows} 行` : `已存 ${d.rows.length} 行，已达上限`;
        bad.push(`${id}（${detail}）`);
      }
    }
  }
  const warn = bad.length
    ? `\n（注意：结果表 ${bad.join("、")} 的明细不完整，不能用于 create_excel_file 的 dataset_ids；如需导出完整明细请缩小范围分批查询。）`
    : "";
  return text + warn + "\n\n可展示的结果表编号：" + ids.join(", ");
}

export function withoutTableRefs(text) {
  return text.replace(REF_LINE, "");
}

export function mergeDatasetBatches(tables, ids) {
  const rows = [];
  const seen = new Set();
  let first;
  for (const rawId of ids) {
    const id = rawId.trim().toUpperCase();
    const dataset = tables.get(id);
    if (!dataset) throw new Error(`找不到本轮结果表 ${id}`);
    if (seen.has(id)) throw new Error(`结果表 ${id} 重复，请只选一次`);
    seen.add(id);
    if (dataset.truncated || Number(dataset.total_rows) > dataset.rows.length) {
      throw new Error(`结果表 ${id} 的明细不完整，请按不重叠的条件拆分查询后再导出`);
    }
    first ||= dataset;
    if (dataset.columns.length !== first.columns.length || dataset.columns.some((c, i) =>
      c.name !== first.columns[i].name || !!c.numeric !== !!first.columns[i].numeric)) {
      throw new Error(`结果表 ${id} 的列与首张表不同，请分工作表导出`);
    }
    for (const row of dataset.rows) rows.push(row);
  }
  return { name: first.name, columns: first.columns, rows };
}

export function selectResultTables(text, tables) {
  const selected = new Map();
  const fingerprints = new Set();
  const answer = text.replace(SELECTION_LINE, (_, ids) => {
    for (const id of ids.split(/[\s,，、]+/)) {
      // 与 ChatService._sanitizeAnalysis 的回答区表格上限一致。
      if (selected.size >= 4) break;
      if (!tables.has(id) || selected.has(id)) continue;
      const d = tables.get(id);
      const fingerprint = JSON.stringify([d.name, d.source, d.columns, d.rows, d.total_rows, d.truncated]);
      if (fingerprints.has(fingerprint)) continue;
      fingerprints.add(fingerprint);
      selected.set(id, d);
    }
    return "";
  }).trimEnd();
  return { answer, datasets: [...selected.values()] };
}
