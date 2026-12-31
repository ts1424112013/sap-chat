sap.ui.define([], function () {
	"use strict";

	/**
	 * =====================================================================
	 * 公司 SAP 知识问答服务封装（V1.0 §3 / §4 / §5 / §6.3 / §9.1）
	 * =====================================================================
	 *  · 对接 SAP /sap/bc/zai_agent/knowledge/config、/knowledge/ask、/knowledge/feedback
	 *  · 兼容未升级后端：探测失败/404 时返回 available:false，前端隐藏「公司知识」入口
	 *  · 演示模式内置完整状态覆盖（SOURCED / ANSWER_ONLY / NO_HIT / DENIED / TIMEOUT / ERROR），
	 *    以及同用户同会话同 requestId 幂等去重与匿名反馈记录
	 *  · 绝不持有或下发知识服务密钥；反馈仅发送脱敏元数据
	 * =====================================================================
	 */

	var MOCK_DEDUP = Object.create(null);
	var MOCK_FEEDBACK = [];

	function agentBase() {
		var c = (window.ZAI_CONFIG && window.ZAI_CONFIG.browserAgent) || {};
		return String(c.path || "/sap/bc/zai_agent").replace(/\/+$/, "");
	}

	function sapQuery() {
		try {
			var q = new URLSearchParams(window.location.search);
			var out = new URLSearchParams();
			["sap-client", "sap-language"].forEach(function (k) {
				if (q.get(k)) { out.set(k, q.get(k)); }
			});
			var s = out.toString();
			return s ? "?" + s : "";
		} catch (e) {
			return "";
		}
	}

	function sapPost(sPath, oBody, oOpt) {
		oOpt = oOpt || {};
		var h = {
			"Content-Type": "application/json",
			"X-Lingxi-Agent": "1",
			"X-Requested-With": "XMLHttpRequest"
		};
		if (oOpt.authHeader && /^Basic\s+\S+$/.test(oOpt.authHeader)) {
			h.Authorization = oOpt.authHeader;
		}
		return fetch(agentBase() + sPath + sapQuery(), {
			method: "POST",
			credentials: "same-origin",
			headers: h,
			body: JSON.stringify(oBody || {}),
			signal: oOpt.signal
		}).then(function (res) {
			return res.text().then(function (sText) {
				var oData = null;
				try { oData = sText ? JSON.parse(sText) : null; } catch (e) { /* 非 JSON */ }
				if (!res.ok) {
					var err = new Error((oData && oData.message) || ("HTTP " + res.status));
					err.status = res.status;
					err.body = oData;
					throw err;
				}
				if (!oData || typeof oData !== "object") { throw new Error("公司知识服务响应不完整，请重试。"); }
				return oData;
			});
		});
	}

	function detectLiveData(sQuery) {
		return /当前库存|实时库存|现在有多少|库存有多少|库存是多少|订单数量|未清数量|实时数据|余额是多少|实际库存|查一下库存/.test(String(sQuery || ""));
	}

	function mockAskResult(oReq) {
		var sQ = String((oReq && oReq.query) || "").trim();
		var sErrCode = String((oReq && (oReq.errorCode || oReq.error_code)) || "").trim();
		var sMod = String((oReq && oReq.module) || "").trim();
		var sSession = String((oReq && oReq.sessionId) || "");
		var sRid = String((oReq && oReq.requestId) || "");
		var sKey = sSession && sRid ? sSession + "::" + sRid : "";
		if (sKey && MOCK_DEDUP[sKey]) {
			return Object.assign({}, MOCK_DEDUP[sKey], { reused: true });
		}
		var bNeedSap = detectLiveData(sQ);
		var sTrace = "KB-MOCK-" + Date.now().toString(36).toUpperCase();
		var oOut;

		if (/无权限|机密|DENIED/i.test(sQ)) {
			oOut = {
				ok: false, status: "DENIED", traceId: sTrace, answer: "", sources: [],
				adapter: "SEARCH", elapsedMs: 120, needsSapVerify: false, reused: false,
				errorCode: "KB_DENIED", message: "知识服务拒绝了当前访问，未返回受限资料。"
			};
		} else if (/超时|TIMEOUT/i.test(sQ)) {
			oOut = {
				ok: false, status: "TIMEOUT", traceId: sTrace, answer: "", sources: [],
				adapter: "SEARCH", elapsedMs: 10000, needsSapVerify: false, reused: false,
				errorCode: "KB_TIMEOUT", message: "公司知识服务响应超时（10s），服务暂不可用，不代表没有相关规定。"
			};
		} else if (/服务异常|KB_ERROR/i.test(sQ)) {
			oOut = {
				ok: false, status: "ERROR", traceId: sTrace, answer: "", sources: [],
				adapter: "SEARCH", elapsedMs: 180, needsSapVerify: false, reused: false,
				errorCode: "KB_ERROR", message: "公司知识服务返回异常，服务暂不可用，不代表没有相关规定。"
			};
		} else if (/NO_HIT|不存在|ZNONE-999|查不到案例/i.test(sQ + " " + sErrCode)) {
			oOut = {
				ok: true, status: "NO_HIT", traceId: sTrace,
				answer: "未找到匹配的公司资料。请补充完整错误码、程序名、模块或操作步骤后再查。",
				sources: [], adapter: "SEARCH", elapsedMs: 210, needsSapVerify: bNeedSap, reused: false,
				errorCode: "", message: ""
			};
		} else if (/仅文字|ANSWER_ONLY|无原文/i.test(sQ)) {
			oOut = {
				ok: true, status: "ANSWER_ONLY", traceId: sTrace,
				answer: "建议先核对物料主档、工厂库存状态（非限制与质检库存分开查看）以及预留/批次限制，再结合现场报错原文进一步确认。",
				sources: [], adapter: "CHAT", elapsedMs: 260, needsSapVerify: bNeedSap, reused: false,
				errorCode: "", message: ""
			};
		} else if (/退料/.test(sQ)) {
			oOut = {
				ok: true, status: "SOURCED", traceId: sTrace,
				answer: "按公司现行 MM 退料作业规范 [K1]，生产/仓管退料需先核对原工单/领料单号与批次，在 SAP 使用对应退料移动类型过账并附质检判定；如遇批次冻结或状态异常可参考历史异常案例 [K2]。",
				sources: [
					{
						ref: "K1", docId: "SOP-MM-204", title: "生产退料与移动类型作业规范",
						kind: "POLICY", revision: "V4.2", scope: "MM / 全厂生效", url: "",
						excerpt: "退料过账前须核对原领料单据、工厂、库位与基本单位；非限制与质检退料须区分移动类型并由仓管复核。"
					},
					{
						ref: "K2", docId: "CASE-MM-089", title: "退料提示库存状态不符的排查记录",
						kind: "CASE", revision: "2", scope: "MM / 历史案例", url: "",
						excerpt: "历史异常：退料过账报错多由目标库位未扩展、批次状态冻结或超原领料量引起，须结合 SAP 实时核实。"
					}
				],
				adapter: "SEARCH", elapsedMs: 290, needsSapVerify: bNeedSap, reused: false,
				errorCode: "", message: ""
			};
		} else if (/领不了|领料|ZDEMO-017|K-017|0017|E017/i.test(sQ + " " + sErrCode)) {
			oOut = {
				ok: true, status: "SOURCED", traceId: sTrace,
				answer: "根据内部历史案例 [K1] 与领料规则 [K2]，账面总数充足但领料失败时，常见原因包括：库存位于质检/冻结状态而非非限制库存、指定批次库存不足或被预留占用。历史案例仅作排查方向，请结合 SAP 核实本次需求量、库存状态与具体报错原文。",
				sources: [
					{
						ref: "K1", docId: "K-017", title: "领料异常排查示例（ZDEMO-017）",
						kind: "CASE", revision: "3", scope: "MM / 领料 / P100", url: "",
						excerpt: "现象：账面总数充足但领料失败。核实方法：核对工厂、库位与单位，分别查非限制(LABST)与质检(INSME)库存，确认需求量、批次与预留。"
					},
					{
						ref: "K2", docId: "SOP-MM-108", title: "仓码发料与库存状态校验规则",
						kind: "POLICY", revision: "V2.1", scope: "MM / 生效制度", url: "",
						excerpt: "领料仅可扣减可用非限制库存，质检与冻结库存未完成放行前不可自动合并为可领用量。"
					}
				],
				adapter: "SEARCH", elapsedMs: 310, needsSapVerify: true, reused: false,
				errorCode: "", message: ""
			};
		} else {
			oOut = {
				ok: true, status: "SOURCED", traceId: sTrace,
				answer: (bNeedSap
					? "公司知识库仅包含流程制度与历史案例，不提供实时 SAP 库存或订单数量；以下为相关业务排查参考 [K1]，如需准确数字请点击下方「结合 SAP 核实」。"
					: "已检索公司 SAP 知识资料 [K1]：请先确认适用的工厂、单据类型与生效版本" + (sMod ? "（模块 " + sMod + "）" : "") + "，如涉及具体系统单据或数量请结合 SAP 查询核实。"),
				sources: [{
					ref: "K1", docId: "DOC-SAP-001", title: "SAP 业务操作与异常排查通则",
					kind: "POLICY", revision: "V1.5", scope: "全员可读", url: "",
					excerpt: "涉及实时业务数字（库存、订单、过账记录）须以授权 SAP 实时查询为准；历史案例仅用于排查参考。"
				}],
				adapter: "SEARCH", elapsedMs: 240, needsSapVerify: bNeedSap, reused: false,
				errorCode: "", message: ""
			};
		}

		if (sKey) {
			MOCK_DEDUP[sKey] = oOut;
		}
		return oOut;
	}

	var Service = {
		_oConfig: null,

		getConfigCache: function () {
			return this._oConfig;
		},

		/** 探测公司知识服务能力（旧后端 404 时静默降级为不可用，隐藏入口） */
		loadConfig: function (oOpt) {
			var that = this;
			oOpt = oOpt || {};
			if (oOpt.mock) {
				var oMockCfg = {
					ok: true,
					enabled: true,
					auto: true,
					available: true,
					adapter: "SEARCH",
					maxCalls: 2,
					defaultMode: "AUTO",
					kbModelId: "KB_DEMO"
				};
				this._oConfig = oMockCfg;
				return Promise.resolve(oMockCfg);
			}
			return sapPost("/knowledge/config", {}, { authHeader: oOpt.authHeader }).then(function (r) {
				var oCfg = {
					ok: !!(r && r.ok !== false),
					enabled: !!(r && r.enabled),
					auto: !!(r && r.auto),
					available: !!(r && r.available),
					adapter: String((r && r.adapter) || "CHAT").toUpperCase(),
					maxCalls: Number((r && r.maxCalls) || 2) || 2,
					defaultMode: String((r && r.defaultMode) || ((r && r.auto) ? "AUTO" : "OFF")).toUpperCase(),
					kbModelId: String((r && r.kbModelId) || "").trim().toUpperCase()
				};
				that._oConfig = oCfg;
				return oCfg;
			}).catch(function () {
				var oOff = {
					ok: false, enabled: false, auto: false, available: false,
					adapter: "CHAT", maxCalls: 2, defaultMode: "OFF", kbModelId: ""
				};
				that._oConfig = oOff;
				return oOff;
			});
		},

		/** 显式「只查公司知识」（后端直接落库与幂等，前端不再重复调 /chat/save） */
		ask: function (oPayload, oOpt) {
			oOpt = oOpt || {};
			if (oOpt.mock) {
				return new Promise(function (resolve, reject) {
					var iTimer = setTimeout(function () {
						if (oOpt.signal && oOpt.signal.aborted) {
							var err = new Error("Aborted");
							err.name = "AbortError";
							reject(err);
							return;
						}
						resolve(mockAskResult(oPayload));
					}, 180);
					if (oOpt.signal) {
						oOpt.signal.addEventListener("abort", function () {
							clearTimeout(iTimer);
							var err = new Error("Aborted");
							err.name = "AbortError";
							reject(err);
						}, { once: true });
					}
				});
			}
			return sapPost("/knowledge/ask", {
				sessionId: oPayload.sessionId || "",
				sessionMode: oPayload.sessionMode === "AGENT" ? "AGENT" : "CHAT",
				scene: oPayload.scene || "",
				requestId: oPayload.requestId || "",
				query: oPayload.query || "",
				module: oPayload.module || "",
				errorCode: oPayload.errorCode || ""
			}, { authHeader: oOpt.authHeader, signal: oOpt.signal });
		},

		/** 发送脱敏反馈（仅类别/来源编号/版本/状态/耗时/反馈，不携带对话或原文） */
		sendFeedback: function (oMeta, oOpt) {
			oOpt = oOpt || {};
			var oSanitized = {
				traceId: String((oMeta && oMeta.traceId) || "").slice(0, 40),
				feedback: String((oMeta && oMeta.feedback) || "").toUpperCase(),
				category: String((oMeta && oMeta.category) || "KB").slice(0, 40),
				sourceId: String((oMeta && oMeta.sourceId) || "").slice(0, 64),
				revision: String((oMeta && oMeta.revision) || "").slice(0, 20),
				status: String((oMeta && oMeta.status) || "").toUpperCase().slice(0, 20),
				elapsedMs: parseInt((oMeta && oMeta.elapsedMs) || 0, 10) || 0
			};
			if (oOpt.mock) {
				MOCK_FEEDBACK.push(oSanitized);
				return Promise.resolve({ ok: true, recorded: true, feedback: oSanitized.feedback });
			}
			return sapPost("/knowledge/feedback", oSanitized, { authHeader: oOpt.authHeader }).catch(function () {
				return { ok: false, recorded: false };
			});
		},

		_mockFeedbackLog: function () {
			return MOCK_FEEDBACK.slice();
		},

		_resetMock: function () {
			Object.keys(MOCK_DEDUP).forEach(function (k) { delete MOCK_DEDUP[k]; });
			MOCK_FEEDBACK.length = 0;
			this._oConfig = null;
		}
	};

	return Service;
});
