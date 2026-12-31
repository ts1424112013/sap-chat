sap.ui.define([], function () {
	"use strict";

	/**
	 * =====================================================================
	 * 浏览器 Agent 演示后端（演示模式 / 后端不可用时）
	 * =====================================================================
	 * 在浏览器里冒充 SAP 的 /sap/bc/zai_agent：运行号、工具清单、工具执行、技能清单、结果导出，
	 * 以及一个固定剧本的"模型"（OpenAI 兼容响应，交给引擎里真正的 Deep Agents 跑）。
	 * 用来不连 SAP / 模型时体验和自测。剧本按问题里的关键字选：
	 *   · 「执行 / 跑 + 报表事务码」→ open_report → 参数卡（引擎拿到卡即停）
	 *   · 「结果 / 导出 / 存」→ list_results → query_result →（选了文件夹且要存）save_result_to_folder
	 *   · 问题里有「技能」→ 先读第一个技能的 SKILL.md
	 *   · 数据分析 / 自动：「统计 / 分布 / 汇总」→ sap_data_analysis；「函数 / 未清采购」→ call_function（都带数据集回界面）
	 *   · Fiori 报表：同原 Agent 演示的 _fioriTurn —— 参数卡 / 候选 / 闸门提示直接回答（不调模型），同意分析后才进模型
	 *   · 自动 / 代码分析：「源码 / 代码 / 类 / 谁调用」→ ADT 代码工具（adt_search → adt_structure → adt_where_used，假 ADT 回应）
 *   · 其余：选了文件夹 → 列计划 / 看文件夹 / 读文件 /（要写时）写汇总；没选 → 查表
	 * 不发任何网络请求。
	 * =====================================================================
	 */

	var ROOT = "/__lingxi_mock_agent";
	var DEMO_ART = "DEMOART0050569C";
	var DEMO_COLS = ["鴻海料號", "倉碼", "庫存"];
	var DEMO_ROWS = [
		["1AM00037", "W01", 1200], ["1AM00074", "W01", 860], ["1AM00111", "W02", 3400], ["1AM00148", "W02", 75],
		["1AM00185", "W03", 2210], ["2BX00010", "W01", 640], ["2BX00020", "W03", 1980], ["3CZ00005", "W02", 15]
	];

	function call(name, args) {
		return { id: "call_" + Math.random().toString(16).slice(2, 10), type: "function", "function": { name: name, arguments: JSON.stringify(args) } };
	}

	function textOf(m) {
		var c = m && m.content;
		if (typeof c === "string") {
			return c;
		}
		return Array.isArray(c) ? c.map(function (p) { return (p && p.text) || ""; }).join("") : "";
	}

	/** 从 ls 的输出里挑一个能读的文本文件 */
	function pickFile(sLs) {
		var a = String(sLs || "").split("\n").map(function (l) { return l.replace(/\s*\(.*$/, "").trim(); });
		return a.filter(function (p) {
			return /\.(csv|txt|md|json|tsv|log)$/i.test(p) && p.indexOf("/.lingxi/") !== 0 && p !== "/灵犀记忆.md";
		})[0] || "";
	}

	function plan(aDone) {
		var a = ["看看文件夹里有什么", "读取相关文件", "回答你的问题"];
		return { todos: a.map(function (s, i) { return { content: s, status: i < aDone ? "completed" : i === aDone ? "in_progress" : "pending" }; }) };
	}

	function scriptFolder(iStep, aMsgs, sQ) {
		var aTool = aMsgs.filter(function (m) { return m.role === "tool"; });
		var sLs = (aTool.filter(function (m) { return /\(directory\)|bytes\)/.test(textOf(m)); })[0] || {});
		var sFile = pickFile(textOf(sLs));
		var bWrite = /写|改|汇总|生成|保存|整理/.test(sQ);
		if (iStep === 0) {
			return [call("write_todos", plan(0))];
		}
		if (iStep === 1) {
			return [call("ls", { path: "/" })];
		}
		// ls 之后的步骤按实际情况排：没有可读文件就不读、不要写就不写，最后都把计划勾完再回答
		var aSteps = [];
		if (sFile) {
			aSteps.push([call("read_file", { file_path: sFile, limit: 20 }), call("write_todos", plan(1))]);
		}
		if (bWrite) {
			aSteps.push([call("write_file", {
				file_path: "/灵犀演示-汇总.md",
				content: "# 灵犀演示汇总\n\n- 问题：" + sQ + "\n- 读取的文件：" + (sFile || "无") + "\n- 生成时间：" + new Date().toLocaleString() + "\n"
			}), call("write_todos", plan(2))]);
		}
		aSteps.push([call("write_todos", plan(3))]);
		return aSteps[iStep - 2] || null;
	}

	function scriptNoFolder(iStep, aMsgs, sQ) {
		if (iStep === 0) {
			return [call("write_todos", { todos: [
				{ content: "在 SAP 里找相关的表", status: "in_progress" },
				{ content: "整理回答", status: "pending" }
			] })];
		}
		if (iStep === 1) {
			return [call("search_tables", { keyword: sQ.replace(/[？?。，,\s]/g, "").slice(0, 4) || "订单" })];
		}
		return null;
	}

	/** 混合诊断（演示 V1.0 §1.1）：同时查公司知识与 SAP 库存快照 */
	function scriptKbHybrid(iStep, aMsgs, sQ) {
		if (iStep === 0) {
			return [
				call("get_stock_snapshot", { plant: "P100", material: "M-01", lgort: "L001" }),
				call("search_sap_knowledge", { query: sQ, module: "MM", error_code: "ZDEMO-017" })
			];
		}
		return null;
	}

	/** 报表：直接开参数卡 */
	function scriptReport(iStep, aMsgs, sQ, sTcode) {
		return iStep === 0 ? [call("open_report", { tcode: sTcode })] : null;
	}

	/** 结果：列结果 → 按库存排前 5 →（要存且有文件夹）存 CSV */
	function scriptResult(iStep, aMsgs, sQ, bFolder) {
		var bSave = bFolder && /存|导出|保存|另存|下载/.test(sQ);
		switch (iStep) {
		case 0: return [call("list_results", {})];
		case 1: return [call("query_result", { result_id: DEMO_ART, sort: { column: "庫存", order: "desc" }, limit: 5, purpose: "库存最高前 5 料号" })];
		case 2: return bSave ? [call("save_result_to_folder", { result_id: DEMO_ART, file_path: "/灵犀导出/成品可用库存.csv" })] : null;
		default: return null;
		}
	}

	/** 不清楚就问：结果里两列都像料号 → 先问用户带哪一列（演示 ask_user） */
	function scriptAsk(iStep) {
		return iStep === 0 ? [call("ask_user", { question: "结果里有两列都像料号，要带哪一列进下一张报表？", options: ["鴻海料號", "客戶料號"] })] : null;
	}

	function answer(aMsgs, sQ, bFolder, sKind) {
		var aTool = aMsgs.filter(function (m) { return m.role === "tool"; }).map(textOf);
		var aRefs = aTool.map(function (s) { return /\n\n可展示的结果表编号：(D\d+)/.exec(s); }).filter(Boolean);
		var sResult = aRefs.length ? "\n[[结果表:" + aRefs[aRefs.length - 1][1] + "]]" : "";
		if (sKind === "KB_HYBRID") {
			return "**SAP 已核实**：P100 工厂 L001 库位物料 M-01 当前有非限制库存 **20 件**、质检库存 **100 件**（其他库位未包含在内）。\n\n" +
				"**公司资料**：内部案例 [K1] 提到，账面总数充足但领料失败时，应优先核对库存状态（非限制与质检分开看）和领料要求。\n\n" +
				"**尚未核实**：现有证据不足以认定仅由质检库存导致失败，还需核对本次领料需求量、批次、预留及具体报错原文。\n\n" +
				"**下一步**：请补充这次领料数量与报错原文，我可继续核对批次库存，无需重复输入工厂、料号和库位。";
		}
		if (sKind === "ADT") {
			return "**ZCL_AI_AGENT_SERVICE**（包 ZIDPPP）是任务模式的编排类（演示数据）。\n\n" +
				"- 新引擎相关的方法：`BROWSER_START`（第 3690 行）、`BROWSER_TOOL`（第 4287 行）、`BROWSER_FINISH`（第 4698 行）；原引擎入口是 `ANALYZE_AGENT`（第 412 行）。\n" +
				"- 被 3 个对象使用：`ZCL_AI_AGENT_HTTP`、`ZCL_AI_DPC_EXT`、`ZCL_AI_SCHEDULE_SERVICE`。\n\n" +
				"（演示模式：ADT 回应是假的，没有连 SAP。）";
		}
		var aLines = ["（演示模式：没有连接 SAP 和模型，下面是固定剧本的结果，用来看任务的流程。）", ""];
		if (sKind === "ASK") {
			var mPick = /用户选择：(.+)/.exec(aTool.join("\n"));
			aLines.push("- 按你选的「" + (mPick ? mPick[1].trim() : "") + "」这一列去重后带进下一张报表的料号参数。",
				"- 真实环境下这一步由报表接力工具 prefill_report 生成参数卡，你核对后提交（演示模式不生成）。");
			return aLines.join("\n");
		}
		if (sKind === "PLAN") {
			aLines.push("- 按受控查询计划统计了物料类型分布：原材料（ROH）最多，9120 个；成品（FERT）1280 个。明细见下方表格，可以直接生成图表。",
				"", "要按工厂再拆分吗？", "[[选项: 按工厂拆分 | 不用了]]");   // 20261110（11.10 #08）：演示回答后的选项按钮
			return aLines.join("\n") + sResult;
		}
		if (sKind === "FUNC") {
			aLines.push("- 调用函数 Z_AI_DEMO_PO_OPEN 查到工厂 1000 有 3 张未清采购单，供应商 100023 占 2 张。明细见下方表格。");
			return aLines.join("\n") + sResult;
		}
		var sSkill = aTool.filter(function (t) { return /以下是管理员维护的做法/.test(t); })[0];
		if (sSkill) {
			var mName = /name: "([^"]+)"/.exec(sSkill);
			aLines.push("- 先读了技能「" + (mName ? mName[1] : "") + "」的做法，再按做法执行。");
		}
		if (sKind === "RESULT") {
			aLines.push("- 本会话的结果「成品可用庫存報表（演示）」共 " + DEMO_ROWS.length + " 行，排名见下方表格。");
			aLines.push("");
			if (aTool.some(function (t) { return /^已保存/.test(t); })) {
				aLines.push("- 整份结果已按你的确认存到 `/灵犀导出/成品可用库存.csv`（Excel 可直接打开）。");
			} else if (aTool.some(function (t) { return /用户拒绝/.test(t); })) {
				aLines.push("- 你拒绝了写文件，所以没有导出。");
			} else if (!bFolder && /存|导出|保存/.test(sQ)) {
				aLines.push("- 要存到电脑上，先点输入框下方的「选择文件夹」。");
			}
			return aLines.join("\n") + sResult;
		}
		if (bFolder) {
			var sLs = aTool.filter(function (t) { return /\(directory\)|bytes\)/.test(t); })[0] || "";
			var sRead = aTool.filter(function (t) { return /^@@ lines/.test(t) && !/sap_skill_id|以下是管理员维护的做法/.test(t); })[0];
			// 和过程里「列目录」那行同一个数法：文件夹、文件分开数（空文件没有 bytes 也算文件）
			var aLs = sLs.split("\n").filter(function (l) { return l.trim() && !/^No files found/.test(l); });
			var nDir = aLs.filter(function (l) { return /\(directory\)\s*$/.test(l); }).length;
			var nFile = aLs.length - nDir;
			aLines.push(aLs.length
				? "- 你选的文件夹里有 **" + nFile + "** 个文件" + (nDir ? "、**" + nDir + "** 个文件夹" : "") + "。"
				: "- 你选的文件夹是空的。");
			if (aLs.length && !sRead) {
				aLines.push("- 里面没有能直接读的文本文件（.csv / .txt / .md / .json 等），所以没有读文件。");
			}
			if (sRead) {
				aLines.push("- 读了其中一个文本文件的前几行：", "", "```", sRead.split("\n").slice(1, 6).join("\n"), "```");
			}
			if (aTool.some(function (t) { return /Successfully wrote/.test(t); })) {
				aLines.push("- 已按你的确认写好 `/灵犀演示-汇总.md`。");
			} else if (aTool.some(function (t) { return /用户拒绝/.test(t); })) {
				aLines.push("- 你拒绝了写文件，所以没有改动任何文件。");
			}
		} else {
			aLines.push("- 没有选择本地文件夹；在 SAP 里查到 2 张相关的表（演示数据）：AFKO 订单表头、AFPO 订单项目。",
				"- 点输入框下方的「选择文件夹」，可以让灵犀读写你电脑上的一个文件夹。");
		}
		return aLines.join("\n");
	}

	/** 演示数据集（与 SAP build_datasets_json 同格式） */
	function demoDs(sName, aCols, aRows, sSource) {
		return {
			name: sName, status: "OK", total_rows: aRows.length, truncated: false, elapsed_ms: 120, source: sSource || "",
			columns: aCols.map(function (c) { return { name: c[0], label: c[1] || c[0], numeric: !!c[2] }; }),
			rows: aRows
		};
	}

	var DS_RESULT = function (iLimit) {
		return demoDs("库存最高前 " + iLimit + " 料号", [["鴻海料號"], ["倉碼"], ["庫存", "", true]],
			DEMO_ROWS.slice().sort(function (a, b) { return b[2] - a[2]; }).slice(0, iLimit), "RESULT:" + DEMO_ART);
	};
	var DS_PLAN = demoDs("按物料类型统计物料数", [["MTART", "物料类型"], ["COUNT", "物料数", true]],
		[["FERT", 1280], ["HALB", 3460], ["ROH", 9120], ["VERP", 410]], "PLAN");
	var DS_FUNC = demoDs("工厂 1000 未清采购", [["EBELN", "采购订单"], ["LIFNR", "供应商"], ["OPEN_QTY", "未清数量", true]],
		[["4500012345", "100023", 1200], ["4500012377", "100045", 300], ["4500012410", "100023", 75]], "FUNC:Z_AI_DEMO_PO_OPEN");

	/** 数据分析：受控查询计划 → 数据集 */
	function scriptPlan(iStep) {
		return iStep === 0 ? [call("sap_data_analysis", { intent: "table_analysis", queries: [{
			name: "按物料类型统计物料数", entity: "MATERIAL", operation: "group", dimensions: ["MTART"], metrics: ["count"], filters: []
		}] })] : null;
	}

	/** 调用函数：未清采购（演示函数） */
	function scriptFunc(iStep) {
		return iStep === 0 ? [call("call_function", { "function": "Z_AI_DEMO_PO_OPEN", purpose: "工厂 1000 未清采购", params: { IV_WERKS: "1000" } })] : null;
	}

	/** 演示标题：从问题里挑出对象名 + 动作（真实环境由模型起） */
	function mockTitle(sQ, sKind) {
		var q = String(sQ || "");
		var mObj = /\b([ZY][A-Z0-9_]{3,}|[A-Z]{2,}\d{2,}[A-Z0-9_]*)\b/i.exec(q);
		var sObj = mObj ? mObj[1].toUpperCase() : "";
		var sAct = ({ ADT: "方法与调用方", REPORT: "报表参数", RESULT: "结果排名与导出", PLAN: "分布统计", FUNC: "未清采购", ASK: "结果接力" })[sKind] || "";
		if (sObj && sAct) {
			return sObj + " " + sAct;
		}
		return q.replace(/^(请|帮我|麻烦|看一下|查一下|看看)/, "").replace(/[，。？！,.?!].*$/, "").slice(0, 16) || "新任务";
	}

	/** ADT 代码工具：找类 → 看结构 → 查谁在用 */
	function scriptAdt(iStep) {
		return [
			[call("adt_search", { query: "ZCL_AI_AGENT*", type: "CLAS" })],
			[call("adt_structure", { object: "ZCL_AI_AGENT_SERVICE" })],
			[call("adt_where_used", { object: "ZCL_AI_AGENT_SERVICE" })]
		][iStep] || null;
	}

	/** 演示用的假 ADT（/sap/bc/adt）：只覆盖剧本用到的几个地址 */
	var ADT_NS = "xmlns:adtcore=\"http://www.sap.com/adt/core\"";
	function adtResponse(sPath) {
		var xml = function (s) {
			return new Response("<?xml version=\"1.0\" encoding=\"utf-8\"?>" + s, { status: 200, headers: { "Content-Type": "application/xml", "x-csrf-token": "DEMO" } });
		};
		var ref = function (n, d) {
			return "<adtcore:objectReference adtcore:uri=\"/sap/bc/adt/oo/classes/" + n.toLowerCase() + "\" adtcore:type=\"CLAS/OC\" adtcore:name=\"" + n +
				"\" adtcore:packageName=\"ZIDPPP\" adtcore:description=\"" + d + "\"/>";
		};
		var p = sPath.split("?")[0];
		if (p === "/sap/bc/adt/discovery") {
			return xml("<app:service xmlns:app=\"http://www.w3.org/2007/app\"/>");
		}
		if (p === "/sap/bc/adt/repository/informationsystem/search") {
			var q = decodeURIComponent((/query=([^&]+)/.exec(sPath) || [])[1] || "").toUpperCase();
			var a = [ref("ZCL_AI_AGENT_SERVICE", "任务编排（演示）"), ref("ZCL_AI_AGENT_HTTP", "新引擎 HTTP 入口（演示）")].filter(function (r) {
				var n = /adtcore:name="([^"]+)"/.exec(r)[1];
				return /\*$/.test(q) ? n.indexOf(q.slice(0, -1)) === 0 : n === q;
			});
			return xml("<adtcore:objectReferences " + ADT_NS + ">" + a.join("") + "</adtcore:objectReferences>");
		}
		if (p === "/sap/bc/adt/oo/classes/zcl_ai_agent_service/objectstructure") {
			var el = function (n, l) {
				return "<abapsource:objectStructureElement adtcore:name=\"" + n + "\" adtcore:type=\"CLAS/OM\" visibility=\"public\">" +
					"<atom:link href=\"./source/main#start=" + l + ",4\" rel=\"definitionIdentifier\"/></abapsource:objectStructureElement>";
			};
			return xml("<abapsource:objectStructureElement xmlns:abapsource=\"http://www.sap.com/adt/abapsource\" xmlns:atom=\"http://www.w3.org/2005/Atom\" " + ADT_NS +
				" adtcore:name=\"ZCL_AI_AGENT_SERVICE\">" + el("ANALYZE_AGENT", 412) + el("BROWSER_START", 3690) + el("BROWSER_TOOL", 4287) + el("BROWSER_FINISH", 4698) +
				"</abapsource:objectStructureElement>");
		}
		if (p === "/sap/bc/adt/repository/informationsystem/usageReferences") {
			var ro = function (n) {
				return "<u:referencedObject isResult=\"true\"><u:adtObject adtcore:name=\"" + n + "\" adtcore:type=\"CLAS/OC\"><adtcore:packageRef adtcore:name=\"ZIDPPP\"/></u:adtObject></u:referencedObject>";
			};
			return xml("<u:usageReferenceResult xmlns:u=\"http://www.sap.com/adt/ris/usageReferences\" " + ADT_NS + "><u:referencedObjects>" +
				ro("ZCL_AI_AGENT_HTTP") + ro("ZCL_AI_DPC_EXT") + ro("ZCL_AI_SCHEDULE_SERVICE") + "</u:referencedObjects></u:usageReferenceResult>");
		}
		return new Response("", { status: 404 });
	}

	/** 演示的节点说明：开始时说打算、要写文件前说为什么（其余步骤不说，同真实提示词的规则） */
	function narrate(sKind, iStep, calls) {
		var sTool = calls && calls[0] && calls[0]["function"] && calls[0]["function"].name;
		if (sTool === "save_result_to_folder") {
			return "排好了。写文件前请你确认：";
		}
		if (iStep !== 0) {
			return "";
		}
		return ({
			RESULT: "先找本会话里的库存结果，在全部行上排出前 10，再看要不要存成 CSV。",
			PLAN: "按受控查询计划统计物料类型分布。",
			FUNC: "用登记的函数查工厂 1000 的未清采购。",
			REPORT: "打开报表的参数卡，参数由你确认后提交。",
			ASK: "结果里有两列像料号，先跟你确认用哪一列。",
			ADT: "先按名字找到这个类，看它的方法结构，再查哪些对象在调用它。"
		})[sKind] || "";
	}

	function demoCsv() {
		var cell = function (v) {
			v = String(v);
			return /[",\r\n]/.test(v) ? "\"" + v.replace(/"/g, "\"\"") + "\"" : v;
		};
		return [DEMO_COLS].concat(DEMO_ROWS).map(function (r) { return r.map(cell).join(","); }).join("\r\n") + "\r\n";
	}

	/** 报表事务码：问题里点名的（不认识时用演示目录里第一张能执行的） */
	function tcodeOf(sQ, aDefs) {
		var m = /([A-Za-z][A-Za-z0-9_]{3,29})/.exec(String(sQ).replace(/报表|执行|跑/g, " "));
		var s = m ? m[1].toUpperCase() : "";
		if (s && aDefs.some(function (d) { return d.TCODE === s; })) {
			return s;
		}
		var d = aDefs.filter(function (x) { return x.EXEC_ENABLED === "X"; })[0];
		return s || (d ? d.TCODE : "ZDPMM702");
	}

	return {
		ROOT: ROOT,
		DEMO_ART: DEMO_ART,

		/**
		 * @param {object} oOpt
		 * @param {boolean} oOpt.folder 选了文件夹
		 * @param {string} oOpt.scene / oOpt.sessionId
		 * @param {{reportDefs?:function():Promise, skills?:function():Promise}} [oOpt.mock] 演示目录（ChatService 的演示数据）
		 */
		createClient: function (oOpt) {
			var o = oOpt || {};
			var mock = o.mock || {};
			var sQuestion = "";
			var sKind = "";
			var sTcode = "";
			var aDefs = [];
			var root = window.location.origin + ROOT;
			var fnResp = function (oBody, bStream) {
				if (bStream && typeof ReadableStream === "function" && typeof TextEncoder === "function") {
					var oChoice = oBody && oBody.choices && oBody.choices[0];
					var oMsg = (oChoice && oChoice.message) || {};
					var aEvs = [];
					var sId = oBody.id || ("mock-" + Date.now());
					var iCreated = oBody.created || Math.floor(Date.now() / 1000);
					var sMod = oBody.model || "mock";
					if (oMsg.reasoning_content) {
						(String(oMsg.reasoning_content).match(/[\s\S]{1,10}/g) || []).forEach(function (sChunk) {
							aEvs.push({ id: sId, object: "chat.completion.chunk", created: iCreated, model: sMod,
								choices: [{ index: 0, delta: { role: "assistant", reasoning_content: sChunk }, finish_reason: null }] });
						});
					}
					if (oMsg.content) {
						(String(oMsg.content).match(/[\s\S]{1,10}/g) || []).forEach(function (sChunk) {
							aEvs.push({ id: sId, object: "chat.completion.chunk", created: iCreated, model: sMod,
								choices: [{ index: 0, delta: { role: "assistant", content: sChunk }, finish_reason: null }] });
						});
					}
					if (oMsg.tool_calls && oMsg.tool_calls.length) {
						aEvs.push({ id: sId, object: "chat.completion.chunk", created: iCreated, model: sMod,
							choices: [{ index: 0, delta: { role: "assistant", tool_calls: oMsg.tool_calls.map(function (tc, idx) {
								return { index: idx, id: tc.id, type: tc.type || "function", "function": tc["function"] };
							}) }, finish_reason: "tool_calls" }] });
					} else {
						aEvs.push({ id: sId, object: "chat.completion.chunk", created: iCreated, model: sMod,
							choices: [{ index: 0, delta: {}, finish_reason: oChoice ? oChoice.finish_reason : "stop" }] });
					}
					if (oBody.usage) {
						aEvs.push({ id: sId, object: "chat.completion.chunk", created: iCreated, model: sMod, choices: [], usage: oBody.usage });
					}
					var oEnc = new TextEncoder();
					var iPos = 0;
					var oStream = new ReadableStream({
						pull: function (ctl) {
							if (iPos < aEvs.length) {
								var oEv = aEvs[iPos++];
								return new Promise(function (r) {
									setTimeout(function () {
										ctl.enqueue(oEnc.encode("data: " + JSON.stringify(oEv) + "\n\n"));
										r();
									}, 16);
								});
							}
							ctl.enqueue(oEnc.encode("data: [DONE]\n\n"));
							ctl.close();
						}
					});
					return Promise.resolve(new Response(oStream, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
				}
				return Promise.resolve(new Response(JSON.stringify(oBody), { status: 200, headers: { "Content-Type": "application/json" } }));
			};
			var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
			var safe = function (fn) {
				try { return Promise.resolve(fn ? fn() : null).catch(function () { return null; }); } catch (e) { return Promise.resolve(null); }
			};
			var scene = String(o.scene || "AUTO").toUpperCase();
			var bRptScene = scene === "AUTO" || scene === "REPORT";
			var sFioriText = "";
			return {
				root: root,
				startRun: function (p) {
					sQuestion = (p && p.question) || "";
					// Fiori：同 SAP V15.23 —— Fiori 场景会话、目录点选「选择报表：…」、或聚焦 Fiori 结果时先走确定性的一轮；
					// 只是聚焦了 Fiori 结果时只认「同意分析」，其余交给模型
					var bPick = /^\s*选择报表\s*[:：]/.test(sQuestion);
					var bFocus = !!(p && p.focusArtifactId && mock.isFioriResult && mock.isFioriResult(p.focusArtifactId));
					var oT = (scene === "FIORI" || bPick || bFocus) && mock.fioriTurn ? mock.fioriTurn() : null;
					if (oT && scene !== "FIORI" && !bPick && oT.kind !== "ANALYZE") {
						oT = null;
					}
					if (oT && oT.kind !== "ANALYZE") {
						var bCard = oT.kind === "CARD" && oT.pending;
						if (String((p && p.kbMode) || "").toUpperCase() !== "OFF") {
							aTools.push({
								name: "search_sap_knowledge",
								description: "查询公司内部 SAP 知识库与历史异常案例（只读）",
								parameters: { type: "object", properties: { query: { type: "string" }, module: { type: "string" }, error_code: { type: "string" } }, required: ["query"] }
							});
						}
						aTools.push({
							name: "get_stock_snapshot",
							description: "查询指定工厂/库位/料号的当前库存快照",
							parameters: { type: "object", properties: { plant: { type: "string" }, material: { type: "string" }, lgort: { type: "string" } }, required: ["plant", "material"] }
						});
						return wait(200).then(function () {
							return {
								runId: "MOCK" + Date.now().toString(36), model: "演示模型", tools: [], skills: [], "export": false,
								answer: oT.answer || "（没有可显示的内容）",
								card: bCard ? {
									tool: "fiori", taskId: "FTASK" + String(o.sessionId || "").substring(0, 8),
									taskModule: "FIORI", taskStatus: "WAITING_INPUT", needsInput: true,
									pendingParamsJson: oT.pending, answer: oT.answer
								} : null
							};
						});
					}
					if (oT) {
						sKind = "FIORI_ANALYZE";
						sFioriText = mock.fioriAnalysis && oT.run ? mock.fioriAnalysis(oT.run) : "（演示）已同意分析。";
					} else if (p && p.focusArtifactId && mock.comboRun) {
						var oCR = mock.comboRun(p.focusArtifactId);
						if (oCR) {
							sKind = "COMBO_ANALYZE";
							sFioriText = mock.comboAnalysis ? mock.comboAnalysis(oCR, sQuestion) : "（演示）已读取多报表轻名片。";
						}
					}
					return Promise.all([safe(mock.reportDefs), safe(mock.skills)]).then(function (a) {
						aDefs = (a[0] && a[0].defs) || [];
						var aSkills = ((a[1] && a[1].enabled !== false && a[1].skills) || []).filter(function (s) {
							return s.id && s.body && s.id !== (p && p.skillId);
						}).slice(0, 40).map(function (s) {
							return { id: s.id, name: s.name, description: s.description, body: s.body };
						});
						var bDataScene = scene === "DATA" || scene === "AUTO";
						if (sKind === "FIORI_ANALYZE" || sKind === "COMBO_ANALYZE") {
							// 已定
						} else if (String((p && p.kbMode) || "").toUpperCase() !== "OFF" &&
							/为什么.*领不了|领料.*失败|退料.*流程|以前有没有遇到|ZDEMO-017|K-017/.test(sQuestion)) {
							sKind = "KB_HYBRID";
						} else if (bRptScene && /执行|跑一下|跑个|开.*报表|报表参数/.test(sQuestion)) {
							sKind = "REPORT";
							sTcode = tcodeOf(sQuestion, aDefs);
						} else if (bDataScene && /函数|未清采购/.test(sQuestion)) {
							sKind = "FUNC";
						} else if (bDataScene && /统计|分布|占比|趋势|汇总/.test(sQuestion) && !/结果/.test(sQuestion)) {
							sKind = "PLAN";
						} else if (/结果/.test(sQuestion) && /料号|料號/.test(sQuestion) && /带|執行|执行|接力/.test(sQuestion)) {
							sKind = "ASK";
						} else if (/结果|导出|存成|另存|排名|最高|最多/.test(sQuestion)) {
							sKind = "RESULT";
						} else if ((scene === "AUTO" || scene === "CODE") && /源码|代码|类|谁调用|哪里用到|where.?used|ZCL_/i.test(sQuestion)) {
							sKind = "ADT";
						}
						var aTools = [{
							name: "search_tables",
							description: "按关键字搜索 SAP 表（表名与描述）",
							parameters: { type: "object", properties: { keyword: { type: "string" } }, required: ["keyword"] }
						}, {
							name: "list_results", description: "列出本会话里可以分析的报表结果", parameters: { type: "object", properties: {} }
						}, {
							name: "read_result", description: "读一份报表结果的概况",
							parameters: { type: "object", properties: { result_id: { type: "string" } }, required: ["result_id"] }
						}, {
							name: "query_result", description: "在一份报表结果的全部行上筛选 / 分组 / 排序",
							parameters: { type: "object", properties: { result_id: { type: "string" }, sort: { type: "object" }, limit: { type: "integer" }, purpose: { type: "string" } }, required: ["result_id"] }
						}];
						if (bDataScene) {
							aTools.push({
								name: "sap_data_analysis", description: "SAP 数据分析(受控查询计划)",
								parameters: { type: "object", properties: { intent: { type: "string" }, queries: { type: "array", items: { type: "object" } } }, required: ["queries"] }
							}, {
								name: "call_function", description: "调用已登记的只读函数",
								parameters: { type: "object", properties: { "function": { type: "string" }, purpose: { type: "string" }, params: { type: "object" } }, required: ["function"] }
							});
						}
						if (mock.fioriTurn) {
							aTools.push({
								name: "open_fiori_report", description: "打开 Fiori 报表参数卡",
								parameters: { type: "object", properties: { report_name: { type: "string" } }, required: ["report_name"] }
							});
						}
						if (bRptScene) {
							aTools.push({
								name: "open_report", description: "打开报表参数卡",
								parameters: { type: "object", properties: { tcode: { type: "string" } }, required: ["tcode"] }
							});
						}
						if (String((p && p.kbMode) || "").toUpperCase() !== "OFF") {
							aTools.push({
								name: "search_sap_knowledge",
								description: "查询公司内部 SAP 知识库与历史异常案例（只读）",
								parameters: { type: "object", properties: { query: { type: "string" }, module: { type: "string" }, error_code: { type: "string" } }, required: ["query"] }
							});
						}
						aTools.push({
							name: "get_stock_snapshot",
							description: "查询指定工厂/库位/料号的当前库存快照",
							parameters: { type: "object", properties: { plant: { type: "string" }, material: { type: "string" }, lgort: { type: "string" } }, required: ["plant", "material"] }
						});
						return wait(200).then(function () {
							return {
								runId: "MOCK" + Date.now().toString(36),
								model: "演示模型",
								tools: aTools,
								skills: aSkills,
								"export": true,
								adt: scene === "AUTO" || scene === "CODE",
								limits: { recursionLimit: 60, maxModelCalls: 40, maxToolCalls: 60, contextTokens: 256000 },
								systemPrompt: "场景：" + scene + "（演示）" + (aDefs.length ? "\n可用的报表：" +
									aDefs.map(function (d) { return d.TCODE + " " + d.NAME; }).join("；") : "")
							};
						});
					});
				},
				execTool: function (p) {
					return wait(400).then(function () {
						var a = p.args || {};
						switch (p.tool) {
						case "get_stock_snapshot":
							return {
								ok: true,
								content: JSON.stringify({
									plant: a.plant || "P100", lgort: a.lgort || "L001",
									scope: a.lgort ? "LOCATION" : "PLANT", coverage: a.lgort ? "SINGLE_LOCATION" : "ALL_LOCATIONS",
									queriedAt: "2026-12-31 10:00:00", recordStatus: "FOUND",
									material: a.material || "M-01", unit: "EA", locationRows: 1,
									totals: { labst: 20, insme: 100, speme: 0 },
									locations: [{ lgort: a.lgort || "L001", labst: 20, insme: 100, speme: 0 }],
									note: "库存为查询时点快照，仅覆盖库位 " + (a.lgort || "L001") + "（不含其他库位）"
								})
							};
						case "search_sap_knowledge":
							return {
								ok: true,
								content: JSON.stringify({
									ok: true, status: "SOURCED", traceId: "KB-DEMO-017",
									answer: "案例 K-017 提到应先核对非限制与质检库存状态，再核实领料需求量、批次与预留。",
									sources: [{
										ref: "K1", docId: "K-017", title: "领料异常排查示例（ZDEMO-017）",
										kind: "CASE", revision: "3", scope: "MM / 领料 / P100", url: "",
										excerpt: "核对库位、库存状态和需求数量；历史案例不直接认定本次原因。"
									}],
									needsSapVerify: false, elapsedMs: 240
								})
							};
						case "search_tables":
							return { ok: true, content: JSON.stringify({ rows: [{ TABNAME: "AFKO", DDTEXT: "订单表头" }, { TABNAME: "AFPO", DDTEXT: "订单项目" }], total: 2 }) };
						case "list_results":
							return { ok: true, content: JSON.stringify({ ok: true, count: 1, results: [{ id: DEMO_ART, label: "成品可用庫存報表（演示）", report: "ZDPMM702", rows: DEMO_ROWS.length }] }) };
						case "read_result":
						case "query_result":
							if (a.result_id !== DEMO_ART) {
								return { ok: true, content: JSON.stringify({ ok: false, error: "结果 " + a.result_id + " 不存在或不属于当前会话" }) };
							}
							var aRows = DEMO_ROWS.slice().sort(function (x, y) { return y[2] - x[2]; }).slice(0, a.limit || 20);
							return { ok: true, content: JSON.stringify({ ok: true, total: DEMO_ROWS.length, columns: DEMO_COLS, rows: aRows }),
								datasets: p.tool === "query_result" ? [DS_RESULT(a.limit || 20)] : undefined };
						case "sap_data_analysis":
							return { ok: true, content: JSON.stringify({ ok: true, datasets: [DS_PLAN] }), datasets: [DS_PLAN] };
						case "call_function":
							return { ok: true, content: JSON.stringify({ ok: true, "function": "Z_AI_DEMO_PO_OPEN", dataset: DS_FUNC }), datasets: [DS_FUNC] };
						case "open_fiori_report":
							var oFt = mock.fioriTurn ? mock.fioriTurn("选择报表：" + (a.report_name || "")) : null;
							if (!oFt || oFt.kind !== "CARD" || !oFt.pending) {
								return { ok: true, content: JSON.stringify({ ok: false, error: (oFt && oFt.answer) || "没有找到这张 Fiori 报表" }) };
							}
							return { ok: true, content: "{\"ok\":true,\"card\":true}", card: {
								tool: "open_fiori_report", taskId: "FTASK" + String(o.sessionId || "").substring(0, 8),
								taskModule: "FIORI", taskStatus: "WAITING_INPUT", needsInput: true, pendingParamsJson: oFt.pending, answer: oFt.answer
							} };
						case "open_report":
							var sTc = String(a.tcode || "").toUpperCase();
							var d = aDefs.filter(function (x) { return x.TCODE === sTc; })[0];
							var aP = ((d && d.PARAMS) || []).filter(function (x) { return x.SEL_KIND !== "F"; });
							if (!d || d.EXEC_ENABLED !== "X" || !aP.length) {
								return { ok: true, content: JSON.stringify({ ok: false, error: "【报表未登记】事务代码 " + sTc + " 未登记或暂未开放执行（演示）" }) };
							}
							var oPend = {
								report_id: d.REPORT_ID, tcode: d.TCODE,
								params: aP.map(function (x) {
									return { param_id: x.PARAM_ID, label: x.DISPLAY_LABEL || x.PARAM_ID, help_text: x.HELP_TEXT || undefined, required: !!x.REQUIRED,
										data_type: x.DATA_TYPE || "CHAR", multi_value: !!x.MULTI_VALUE, range_allowed: !!x.RANGE_ALLOWED };
								})
							};
							return { ok: true, content: "{\"ok\":true,\"card\":true}", card: {
								tool: "open_report",
								taskId: "RTASK" + String(o.sessionId || "").substring(0, 8),
								taskModule: "REPORT", taskStatus: "WAITING_INPUT", needsInput: true,
								pendingParamsJson: JSON.stringify(oPend),
								answer: "【" + (d.REPORT_KIND === "FUNC" ? "函数 " : "") + (d.NAME || sTc) +
									"】请在下方核对参数后提交。（演示模式，不会提交后台作业）"
							} };
						default:
							return { ok: false, message: "演示后端没有这个工具：" + p.tool };
						}
					});
				},
				exportResult: function (p) {
					return wait(300).then(function () {
						if (p.resultId !== DEMO_ART) {
							throw new Error("结果 " + p.resultId + " 不存在或不属于当前会话");
						}
						return { ok: true, label: "成品可用庫存報表（演示）", rows: DEMO_ROWS.length, columns: DEMO_COLS.length, truncated: false, csv: demoCsv() };
					});
				},
				adtFetch: function (sPath) {
					return wait(250).then(function () { return adtResponse(sPath); });
				},
				auditAdt: (function () {
					var iSeq = 1000;
					return function (p) { return Promise.resolve({ ok: true, seq: p && p.seq ? p.seq : ++iSeq }); };
				}()),
				finishRun: function (p) {
					// 演示：精简过程记录存在本机（按会话），重开会话时画回来；真实环境存在 SAP（ZAI_BSTEP）
					try {
						var k = "lingxi-mock-steps:" + (o.sessionId || "");
						var a = JSON.parse(window.localStorage.getItem(k) || "[]");
						a.push({ msgSeq: 0, status: p && p.status, answerHead: String((p && p.answer) || "").slice(0, 60), steps: (p && p.steps) || [] });
						window.localStorage.setItem(k, JSON.stringify(a.slice(-50)));
					} catch (e) { /* 存不了就算了 */ }
					return Promise.resolve({ ok: true });
				},
				getSteps: function (p) {
					var a = [];
					try { a = JSON.parse(window.localStorage.getItem("lingxi-mock-steps:" + ((p && p.sessionId) || "")) || "[]"); } catch (e) { a = []; }
					return Promise.resolve({ runs: a });
				},
				modelFetch: function () {
					return function (url, init) {
						var oReq = {};
						try { oReq = JSON.parse((init && init.body) || "{}"); } catch (e) { /* ignore */ }
						var aMsgs = oReq.messages || [];
						var sFirst = textOf(aMsgs.filter(function (m) { return m.role === "user"; })[0]);
						var sSys = aMsgs.filter(function (m) { return m.role === "system"; }).map(textOf).join("\n");
						// 只数本轮（最后一条用户消息之后）的模型步骤；同一会话前几轮的回答也在 messages 里
						var iLastUser = -1;
						aMsgs.forEach(function (m, i) { if (m.role === "user") { iLastUser = i; } });
						var aTurn = aMsgs.slice(iLastUser + 1);
						var iStep = aTurn.filter(function (m) { return m.role === "assistant"; }).length;
						aMsgs = aMsgs.slice(Math.max(0, iLastUser));   // 剧本只看本轮的工具结果
						var calls;
						var sText = "";
						// 20261108：会话标题请求（引擎在第一轮回答后发）——按问题起一个演示标题
						if (/^你在给一段 SAP 业务助手的对话起标题/.test(sSys)) {
							return wait(300).then(function () {
								return fnResp({ id: "mock-title", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "mock",
									choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: mockTitle(sQuestion, sKind) } }],
									usage: { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68 } });
							});
						}
						if (/^子任务/.test(sFirst)) {
							sText = "子任务完成（演示）";
						} else {
							// 问题里提到「技能」且系统提示里列了技能 → 第一步先读技能
							var mSkill = /技能/.test(sQuestion) && /(\/(?:SAP技能|\.lingxi\/技能)\/[^\s)`'"]+\/SKILL\.md)/.exec(sSys);
							var iOff = mSkill ? 1 : 0;
							if (sKind === "FIORI_ANALYZE" || sKind === "COMBO_ANALYZE") {
								calls = null;   // 结果上下文已在系统说明里（演示：直接给统计解读）
							} else if (mSkill && iStep === 0) {
								calls = [call("read_file", { file_path: mSkill[1] })];
							} else if (sKind === "KB_HYBRID") {
								calls = scriptKbHybrid(iStep - iOff, aMsgs, sQuestion);
							} else if (sKind === "PLAN") {
								calls = scriptPlan(iStep - iOff);
							} else if (sKind === "FUNC") {
								calls = scriptFunc(iStep - iOff);
							} else if (sKind === "REPORT") {
								calls = scriptReport(iStep - iOff, aMsgs, sQuestion, sTcode);
							} else if (sKind === "ASK") {
								calls = scriptAsk(iStep - iOff);
							} else if (sKind === "ADT") {
								calls = scriptAdt(iStep - iOff);
							} else if (sKind === "RESULT") {
								calls = scriptResult(iStep - iOff, aMsgs, sQuestion, o.folder);
							} else {
								calls = o.folder ? scriptFolder(iStep - iOff, aMsgs, sQuestion) : scriptNoFolder(iStep - iOff, aMsgs, sQuestion);
							}
							if (!calls) {
								sText = (sKind === "FIORI_ANALYZE" || sKind === "COMBO_ANALYZE") ? sFioriText : answer(aMsgs, sQuestion, o.folder, sKind);
							}
						}
						var bHasImg = aMsgs.some(function (m) {
							return m && m.role === "user" && Array.isArray(m.content) &&
								m.content.some(function (p) { return p && p.type === "image_url"; });
						});
						if (bHasImg && !calls && !sText) {
							sText = "已收到你粘贴的图片（演示模式）。真实模型会根据图片内容结合 SAP 工具进行识别与分析。";
						} else if (bHasImg && sText && sText.indexOf("图片") < 0) {
							sText = "已收到你附带的图片。\n\n" + sText;
						}
						return wait(calls ? 500 : 260).then(function () {
							return fnResp({
								id: "mock-" + Date.now(), object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "mock",
								choices: [{ index: 0, finish_reason: calls ? "tool_calls" : "stop",
									message: calls ? { role: "assistant", content: narrate(sKind, iStep, calls), tool_calls: calls }
										: { role: "assistant", reasoning_content: oReq.stream ? "已整理完工具结果，准备直接流式输出回答。" : "", content: sText } }],
								// 演示：按请求体大小粗估用量（界面的上下文用量条）
								usage: { prompt_tokens: Math.round(((init && init.body) || "").length / 2.5), completion_tokens: 40, total_tokens: 0 }
							}, !!oReq.stream);
						});
					};
				}
			};
		}
	};
});
