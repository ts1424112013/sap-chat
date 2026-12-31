sap.ui.define([
	"sap/m/ActionSheet",
	"sap/m/Button",
	"zai/chat/utils/Toast",
	"zai/chat/service/ChatService",
	"zai/chat/service/KnowledgeService",
	"zai/chat/utils/Formatter"
], function (ActionSheet, Button, MessageToast, ChatService, KnowledgeService, Formatter) {
	"use strict";

	/**
	 * =====================================================================
	 * App 控制器拆分块：公司知识入口、来源卡片、结合 SAP 核实与反馈（V1.0）
	 * =====================================================================
	 *  · 输入框工具区「公司知识」三态选择：自动(AUTO) / 只查知识(ONLY) / 本轮不查(OFF)
	 *  · 仅服务已启用且用户有权访问时显示；手动选择仅影响本轮，发送后自动恢复系统默认
	 *  · 只查知识在普通对话和 Agent 模式都可用，零业务工具调用，主模型停用仍可独立答复
	 *  · 严格区分 SOURCED / ANSWER_ONLY / NO_HIT / DENIED / TIMEOUT / ERROR 五类状态
	 *  · 停止或切换会话后丢弃迟到的知识答复；提供「结合 SAP 核实」与脱敏反馈按钮
	 * 方法名统一 _kb / onOpenKbMenu / fmtKb 前缀。
	 * =====================================================================
	 */

	function esc(s) {
		return Formatter.escapeHtml(s == null ? "" : String(s));
	}

	function modeLabel(sMode) {
		switch (String(sMode || "").toUpperCase()) {
		case "ONLY": return "只查知识";
		case "OFF": return "本轮不查";
		default: return "公司知识·自动";
		}
	}

	function kindLabel(sKind) {
		switch (String(sKind || "").toUpperCase()) {
		case "POLICY": return "现行制度";
		case "CASE": return "历史案例";
		default: return "参考资料";
		}
	}

	return {

		_kbInit: function () {
			var that = this;
			var oChat = this.getView().getModel("chat");
			var bMock = ChatService.getMode() === "mock";
			var sAuth = ChatService._basicHeader ? ChatService._basicHeader() : "";
			this._kbBindEvents();
			return KnowledgeService.loadConfig({ mock: bMock, authHeader: sAuth }).then(function (oCfg) {
				var sDef = oCfg.available ? (oCfg.auto ? "AUTO" : "OFF") : "OFF";
				oChat.setProperty("/kb", {
					visible: !!oCfg.available,
					enabled: !!oCfg.enabled,
					auto: !!oCfg.auto,
					adapter: oCfg.adapter || "CHAT",
					kbModelId: oCfg.kbModelId || "",
					defaultMode: sDef,
					turnMode: sDef,
					label: modeLabel(sDef)
				});
				that._kbPaintButtons(sDef);
				if (that._syncModelList) {
					that._syncModelList();
				}
			});
		},

		_kbPaintButtons: function (sMode) {
			var m = String(sMode || "").toUpperCase();
			["kbBtnHero", "kbBtnDock"].forEach(function (sId) {
				var oBtn = this.byId && this.byId(sId);
				if (oBtn && oBtn.toggleStyleClass) {
					oBtn.toggleStyleClass("kbPillOnly", m === "ONLY");
					oBtn.toggleStyleClass("kbPillAuto", m === "AUTO");
					oBtn.toggleStyleClass("kbPillOff", m === "OFF");
				}
			}, this);
		},

		_kbModelId: function () {
			var oKb = this.getView && this.getView() && this.getView().getModel("chat") &&
				this.getView().getModel("chat").getProperty("/kb");
			return String((oKb && oKb.kbModelId) || "").toUpperCase();
		},

		_kbTurnMode: function () {
			var oKb = this.getView().getModel("chat").getProperty("/kb") || {};
			if (!oKb.visible) {
				return "OFF";
			}
			return String(oKb.turnMode || oKb.defaultMode || "OFF").toUpperCase();
		},

		_kbSetTurnMode: function (sMode) {
			var oChat = this.getView().getModel("chat");
			var oKb = Object.assign({}, oChat.getProperty("/kb") || {});
			var m = String(sMode || "").toUpperCase();
			if (m === "AUTO" && !oKb.auto) {
				m = "OFF";
			}
			if (["AUTO", "ONLY", "OFF"].indexOf(m) < 0) {
				m = oKb.defaultMode || "OFF";
			}
			oKb.turnMode = m;
			oKb.label = modeLabel(m);
			oChat.setProperty("/kb", oKb);
			this._kbPaintButtons(m);
		},

		/** 发送后将手动选择恢复为系统默认（仅影响当次提问） */
		_kbResetTurnMode: function () {
			var oChat = this.getView().getModel("chat");
			var oKb = oChat.getProperty("/kb") || {};
			if (!oKb.visible) { return; }
			this._kbSetTurnMode(oKb.defaultMode || (oKb.auto ? "AUTO" : "OFF"));
		},

		onOpenKbMenu: function (oEvent) {
			var that = this;
			var oChat = this.getView().getModel("chat");
			var oKb = oChat.getProperty("/kb") || {};
			if (!oKb.visible) {
				return;
			}
			var sCur = this._kbTurnMode();
			var aBtns = [];
			if (oKb.auto) {
				aBtns.push(new Button({
					text: (sCur === "AUTO" ? "✓ " : "") + "自动（按问题需要结合公司知识）",
					icon: "sap-icon://learning-assistant",
					press: function () { that._kbSetTurnMode("AUTO"); }
				}));
			}
			aBtns.push(new Button({
				text: (sCur === "ONLY" ? "✓ " : "") + "只查知识（仅查公司资料，不查 SAP 业务表）",
				icon: "sap-icon://course-book",
				press: function () { that._kbSetTurnMode("ONLY"); }
			}));
			aBtns.push(new Button({
				text: (sCur === "OFF" ? "✓ " : "") + "本轮不查（不发起新的公司知识查询）",
				icon: "sap-icon://decline",
				press: function () { that._kbSetTurnMode("OFF"); }
			}));
			var oSheet = new ActionSheet({
				placement: "Top",
				showCancelButton: true,
				buttons: aBtns,
				afterClose: function () { oSheet.destroy(); }
			});
			this.getView().addDependent(oSheet);
			oSheet.openBy(oEvent.getSource());
		},

		/**
		 * 构造公司知识证据块 HTML（区分 SOURCED / ANSWER_ONLY / NO_HIT / DENIED / TIMEOUT / ERROR，
		 * 附「结合 SAP 核实」与「解决了 / 没解决 / 资料过期」脱敏反馈条）
		 */
		_kbEvidenceHtml: function (oEv, oMeta) {
			if (!oEv || typeof oEv !== "object") {
				return "";
			}
			oMeta = oMeta || {};
			var sSt = String(oEv.status || "").toUpperCase();
			var aSrc = Array.isArray(oEv.sources) ? oEv.sources : [];
			var sTrace = String(oEv.traceId || "");
			var sQ = String(oMeta.question || "");
			var sFirstSrcId = (aSrc[0] && (aSrc[0].docId || aSrc[0].ref)) || "";
			var sFirstRev = (aSrc[0] && aSrc[0].revision) || "";
			var iMs = parseInt(oEv.elapsedMs || 0, 10) || 0;
			var aParts = [];

			if (oMeta.onlyMode) {
				aParts.push('<div class="kbModeTag">仅查公司知识 · 未调用 SAP 业务工具</div>');
			}

			if (sSt === "SOURCED" && aSrc.length) {
				var aCards = aSrc.map(function (src) {
					var sKindCls = src.kind === "POLICY" ? "kbKindPolicy" : (src.kind === "CASE" ? "kbKindCase" : "kbKindDoc");
					var sLink = src.url && /^https?:\/\//i.test(src.url)
						? '<a class="kbSrcLink" href="' + esc(src.url) + '" target="_blank" rel="noopener noreferrer">打开原文 ↗</a>'
						: "";
					return '<details class="kbSrcCard">' +
						'<summary class="kbSrcHead">' +
						'<span class="kbRef">[' + esc(src.ref || "K") + "]</span>" +
						'<span class="kbKind ' + sKindCls + '">' + esc(kindLabel(src.kind)) + "</span>" +
						'<span class="kbSrcTitle">' + esc(src.title || src.docId || "公司资料") + "</span>" +
						(src.docId ? '<span class="kbSrcMeta">' + esc(src.docId) + (src.revision ? " · " + esc(src.revision) : "") + "</span>" : "") +
						"</summary>" +
						'<div class="kbSrcBody">' +
						(src.scope ? '<div class="kbSrcScope">适用范围：' + esc(src.scope) + "</div>" : "") +
						(src.excerpt ? '<div class="kbSrcExcerpt">' + esc(src.excerpt) + "</div>" : "") +
						sLink +
						"</div></details>";
				});
				aParts.push('<div class="kbSec"><div class="kbSecTitle">公司资料出处（' + aSrc.length + ' 条已核验）</div>' + aCards.join("") + "</div>");
			} else if (sSt === "ANSWER_ONLY") {
				aParts.push('<div class="kbBanner kbBannerWarn"><strong>知识助手建议，未提供原文</strong> · 以上内容仅作排查参考，不代表正式检索命中或现行规定，请结合 SAP 实际数据与制度原文核实。</div>');
			} else if (sSt === "NO_HIT") {
				aParts.push('<div class="kbBanner kbBannerNeutral"><strong>未找到匹配的公司资料</strong> · 建议补充完整错误码、程序名、模块或具体操作步骤后重试。</div>');
			} else if (sSt === "DENIED") {
				aParts.push('<div class="kbBanner kbBannerMuted"><strong>无权限访问对应知识范围</strong> · 已停止该知识路径，未返回受限资料。</div>');
			} else if (sSt === "TIMEOUT" || sSt === "ERROR") {
				aParts.push('<div class="kbBanner kbBannerErr"><strong>公司知识服务暂不可用</strong> · ' +
					esc(oEv.message || "服务超时或返回异常") + "（不代表没有此规定）。</div>");
			}

			if (oEv.needsSapVerify) {
				aParts.push('<div class="kbVerifyRow">' +
					'<span class="kbVerifyText">涉及当前库存、订单或现场数据，需要查 SAP 才能确认。</span>' +
					'<button type="button" class="kbVerifyBtn" data-kb-verify="1" data-kb-q="' + esc(sQ) + '">结合 SAP 核实</button>' +
					"</div>");
			}

			if (sSt === "SOURCED" || sSt === "ANSWER_ONLY" || sSt === "NO_HIT") {
				aParts.push('<div class="kbFbRow" data-kb-trace="' + esc(sTrace) + '" data-kb-status="' + esc(sSt) +
					'" data-kb-src="' + esc(sFirstSrcId) + '" data-kb-rev="' + esc(sFirstRev) + '" data-kb-ms="' + iMs + '">' +
					'<span class="kbFbLbl">这次知识回答有帮助吗？</span>' +
					'<button type="button" class="kbFbBtn" data-kb-fb="SOLVED">解决了</button>' +
					'<button type="button" class="kbFbBtn" data-kb-fb="UNSOLVED">没解决</button>' +
					'<button type="button" class="kbFbBtn" data-kb-fb="OUTDATED">资料过期</button>' +
					"</div>");
			}

			return aParts.length ? '<div class="kbPanel">' + aParts.join("") + "</div>" : "";
		},

		_kbBindEvents: function () {
			if (this._bKbEventsBound || typeof document === "undefined") {
				return;
			}
			this._bKbEventsBound = true;
			var that = this;
			document.addEventListener("click", function (oEv) {
				var oVerify = oEv.target && oEv.target.closest && oEv.target.closest("[data-kb-verify]");
				if (oVerify) {
					oEv.preventDefault();
					var sQ = oVerify.getAttribute("data-kb-q") || "";
					that._kbVerifyInSap(sQ);
					return;
				}
				var oFb = oEv.target && oEv.target.closest && oEv.target.closest("[data-kb-fb]");
				if (oFb && !oFb.disabled) {
					oEv.preventDefault();
					var oRow = oFb.closest(".kbFbRow");
					var sVal = oFb.getAttribute("data-kb-fb");
					var oMeta = {
						traceId: oRow ? oRow.getAttribute("data-kb-trace") : "",
						status: oRow ? oRow.getAttribute("data-kb-status") : "",
						sourceId: oRow ? oRow.getAttribute("data-kb-src") : "",
						revision: oRow ? oRow.getAttribute("data-kb-rev") : "",
						elapsedMs: oRow ? parseInt(oRow.getAttribute("data-kb-ms") || "0", 10) : 0,
						category: "KB",
						feedback: sVal
					};
					var bMock = ChatService.getMode() === "mock";
					var sAuth = ChatService._basicHeader ? ChatService._basicHeader() : "";
					KnowledgeService.sendFeedback(oMeta, { mock: bMock, authHeader: sAuth }).then(function () {
						if (oRow) {
							var aBtns = oRow.querySelectorAll(".kbFbBtn");
							Array.prototype.forEach.call(aBtns, function (b) {
								b.disabled = true;
								b.classList.toggle("is-picked", b === oFb);
							});
							var oLbl = oRow.querySelector(".kbFbLbl");
							if (oLbl) { oLbl.textContent = "已记录反馈（仅脱敏指标）"; }
						}
						MessageToast.show("已记录反馈");
					});
				}
			});
		},

		/** 「结合 SAP 核实」：切到 Agent 模式并在 SAP 端按用户真实权限重新核权（不继承额外权限） */
		_kbVerifyInSap: function (sQuestion) {
			var oChat = this.getView().getModel("chat");
			if (oChat.getProperty("/busy")) {
				MessageToast.show(this._rb().getText("busyWait"));
				return;
			}
			if (this._kbTurnMode && this._kbTurnMode() === "ONLY") {
				this._kbResetTurnMode();
			}
			if (this._jumpToAgentScene) {
				this._jumpToAgentScene("AUTO", sQuestion);
			}
		},

		_kbStop: function () {
			if (this._oKbAbort) {
				try { this._oKbAbort.abort(); } catch (e) { /* ignore */ }
				this._oKbAbort = null;
			}
		},

		/**
		 * 显式「只查知识」执行路径：普通对话与 Agent 模式通用，零业务工具调用，
		 * 不依赖主模型启用，由 SAP /knowledge/ask 直接落库与幂等去重，停止/切会话丢弃迟到响应。
		 */
		_kbSendOnly: function (oCfg) {
			var that = this;
			var oChatModel = this.getView().getModel("chat");
			var oRB = this._rb();
			var sText = String((oCfg && oCfg.displayText) || "").trim();
			if (!sText) { return; }

			var oCtx = oChatModel.getProperty("/currentSession") || {};
			var sMode = oCtx.mode === "AGENT" ? "AGENT" : "CHAT";
			var sSessionId = oCtx.id;
			if (!sSessionId) {
				sSessionId = this._newSessionId();
				this._setSessionContext({ id: sSessionId, mode: sMode, agentType: oCtx.agentType || "", status: "IDLE" });
			}
			var sReqId = this._newSessionId();
			this._ensureSessionEntry(sSessionId, sText, sMode, oCtx.agentType || "", "IDLE");
			this._setViewLayout(true);

			var oUserEntry = this._buildEntry("user", sText, "", "只查公司知识");
			oUserEntry.question = sText;
			oUserEntry.sentAt = Date.now();
			oChatModel.getProperty("/messages").push(oUserEntry);
			if (!oCfg.keepInput) {
				oChatModel.setProperty("/input", "");
				var oSentState = this._mSessionMessages && this._mSessionMessages[sSessionId];
				if (oSentState) { oSentState.draft = ""; }
			}
			this._kbResetTurnMode();

			var oPending = this._buildEntry("assistant", "", "", "仅查公司知识");
			oPending.sender = "公司知识助手";
			oPending.time = "";
			oPending.html = "";
			oPending.streaming = true;
			oPending.waiting = true;
			var iIdx = oChatModel.getProperty("/messages").length;
			oChatModel.getProperty("/messages").push(oPending);
			this._refreshMessages();
			this._scrollToBottom();
			this._startThinkingTicker(iIdx, false);

			oChatModel.setProperty("/busy", true);
			this._setSendBtnBusy(true);
			this._syncActivity();

			var sSendToken = this._newSessionId();
			this._sStreamToken = sSendToken;
			this._sAbortToken = "";
			this._mSessRun = this._mSessRun || {};
			this._mSessRun[sSendToken] = sSessionId;
			this._syncSessionRunning();

			var oAbort = new AbortController();
			this._oKbAbort = oAbort;

			var fnIsCurrent = function () {
				var oNow = oChatModel.getProperty("/currentSession") || {};
				if (!(that._sStreamToken === sSendToken && oNow.id === sSessionId)) {
					return false;
				}
				var aNow = oChatModel.getProperty("/messages") || [];
				if (!aNow[iIdx] || aNow[iIdx].uid !== oPending.uid) {
					var iFound = aNow.findIndex(function (m) { return m && m.uid === oPending.uid; });
					if (iFound < 0) { return false; }
					iIdx = iFound;
				}
				return true;
			};

			var fnFinish = function () {
				if (!fnIsCurrent()) { return; }
				that._stopThinkingTicker();
				oChatModel.setProperty("/busy", false);
				that._setSendBtnBusy(false);
				that._syncActivity();
				that._refreshMessages();
				that._scrollToBottom();
				that._refreshSessions();
			};

			var bMock = ChatService.getMode() === "mock";
			var sAuth = ChatService._basicHeader ? ChatService._basicHeader() : "";
			// 提取文本中的报错码线索（保留大小写和前导零）
			var mCode = /\b([ZY][A-Z0-9_-]{2,20}|[A-Z]{2,8}-\d{2,6}|[EWI]\d{3,4}|00\d{2,4})\b/.exec(sText);

			return KnowledgeService.ask({
				sessionId: sSessionId,
				sessionMode: sMode,
				scene: oCtx.agentType || "",
				requestId: sReqId,
				query: sText,
				errorCode: mCode ? mCode[1] : ""
			}, { mock: bMock, authHeader: sAuth, signal: oAbort.signal }).then(function (oEv) {
				if (that._oKbAbort === oAbort) { that._oKbAbort = null; }
				if (!fnIsCurrent()) {
					that._refreshSessions();
					return;
				}
				that._stopThinkingTicker();
				var sSt = String((oEv && oEv.status) || "ERROR").toUpperCase();
				var sAns = (oEv && oEv.answer) || (oEv && oEv.message) || oRB.getText("emptyAnswer");
				if (sSt === "DENIED") {
					sAns = (oEv && oEv.message) || "无权限访问对应公司知识范围，已停止该查询。";
				} else if (sSt === "TIMEOUT" || sSt === "ERROR") {
					sAns = (oEv && oEv.message) || "公司知识服务暂不可用，请稍后重试（不代表没有此规定）。";
				}
				var sFinalHtml = Formatter.sanitizeHtml(Formatter.markdownToHtml(sAns));
				var sEvHtml = that._kbEvidenceHtml(oEv, { onlyMode: true, question: sText });
				var sElapsed = oEv && oEv.elapsedMs
					? "仅查公司知识 · " + (oEv.elapsedMs / 1000).toFixed(1) + "s"
					: "仅查公司知识";
				oChatModel.setProperty("/messages/" + iIdx + "/waiting", false);
				oChatModel.setProperty("/messages/" + iIdx + "/streaming", false);
				oChatModel.setProperty("/messages/" + iIdx + "/raw", sAns);
				oChatModel.setProperty("/messages/" + iIdx + "/html", sFinalHtml);
				oChatModel.setProperty("/messages/" + iIdx + "/kbHtml", sEvHtml);
				oChatModel.setProperty("/messages/" + iIdx + "/meta", sElapsed);
				oChatModel.setProperty("/messages/" + iIdx + "/time", Formatter.formatTime(""));
				oChatModel.setProperty("/messages/" + iIdx + "/kbEvidence", oEv);
				var oBody = that._findMsgBodyCtrl && that._findMsgBodyCtrl(iIdx);
				if (oBody && oBody.getDomRef()) {
					oBody.getDomRef().innerHTML = sFinalHtml;
				}
				if (bMock && ChatService._mockRecordExchange) {
					ChatService._mockRecordExchange({
						sessionId: sSessionId, question: sText, modelId: that._kbModelId() || "KB_DEMO", scene: ""
					}, sAns);
				}
				fnFinish();
			}).catch(function (oErr) {
				if (that._oKbAbort === oAbort) { that._oKbAbort = null; }
				if (oAbort.signal.aborted || (oErr && oErr.name === "AbortError")) {
					return;
				}
				if (!fnIsCurrent()) { return; }
				that._stopThinkingTicker();
				var sErrMsg = (oErr && oErr.message) || "公司知识查询失败，请稍后重试。";
				var oFailEv = { ok: false, status: "ERROR", message: sErrMsg, sources: [] };
				oChatModel.setProperty("/messages/" + iIdx + "/waiting", false);
				oChatModel.setProperty("/messages/" + iIdx + "/streaming", false);
				oChatModel.setProperty("/messages/" + iIdx + "/raw", sErrMsg);
				oChatModel.setProperty("/messages/" + iIdx + "/html", Formatter.sanitizeHtml(Formatter.markdownToHtml(sErrMsg)));
				oChatModel.setProperty("/messages/" + iIdx + "/kbHtml", that._kbEvidenceHtml(oFailEv, { onlyMode: true, question: sText }));
				oChatModel.setProperty("/messages/" + iIdx + "/time", Formatter.formatTime(""));
				fnFinish();
			}).then(function (v) {
				that._sessRunDone(sSendToken);
				return v;
			}, function (e) {
				that._sessRunDone(sSendToken);
				throw e;
			});
		}
	};
});
