sap.ui.define([
	"sap/m/Popover",
	"sap/ui/core/HTML",
	"zai/chat/utils/Toast",
	"zai/chat/service/ChatService",
	"zai/chat/utils/Formatter"
], function (Popover, CoreHTML, MessageToast, ChatService, Formatter) {
	"use strict";

	/**
	 * =====================================================================
	 * App 控制器拆分块：极简多报表「一起分析」（V3.0）
	 * =====================================================================
	 *  · 无右侧常驻面板、无前端手动 JOIN / APPEND / 关联列配置
	 *  · 用户在正式报表结果卡（REPORT_RESULT / 开放分析的 FIORI_RESULT）点「+ 一起分析」
	 *    （再点取消），已选报表以紧凑附件胶囊形式显示在输入框上方，跨会话保留
	 *  · 顶栏按钮打开轻量 Popover：查看/移出已选报表、快速勾选本会话其他报表、
	 *    可选勾选「在新会话中提问」（默认留在当前 Agent 会话）
	 *  · 发送问题时（已选 >= 2 份）：调 ComboCreate(mode:"SIDE") 生成零明细行轻名片包，
	 *    在对话流插入紧凑来源卡并聚焦 COMBO_RESULT，紧接着发送用户问题；
	 *    后端三层按需取数（首轮轻名片 → query_result 单表全量查 → combine_report_results 后台核对）
	 *  · 向后兼容：历史 JOIN / APPEND / 旧 SIDE 组合结果卡仍按原表格 + 来源卡展示
	 * 方法名统一 _cbx 前缀；报表接力保留 _rl 前缀。
	 * =====================================================================
	 */

	var STORE_PREFIX = "zaiChat.combo.v3.";
	var MAX_ITEMS = 6;

	var QUICK_PROMPTS = [
		{ label: "对比主要差异", text: "对比这几份报表的总体情况、主要差异和异常项" },
		{ label: "核对缺口异常", text: "按共同关键维度核对这几份报表的差异与缺口，列出差异最大的前 20 项" },
		{ label: "排查未匹配项", text: "排查这几份报表之间有没有漏单、未匹配或数据不一致的记录" }
	];

	var esc = function (s) { return Formatter.escapeHtml(s === undefined || s === null ? "" : String(s)); };

	var fmtInt = function (n) {
		var i = parseInt(n, 10) || 0;
		return i.toLocaleString ? i.toLocaleString("zh-CN") : String(i);
	};

	var ICON = {
		stack: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 3 8.5l9 4.5 9-4.5L12 4Z"/><path d="m3 12.5 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/></svg>',
		close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>'
	};

	return {

		/* ---------------------------------------------------------
		 * 状态与本机记录（只存轻量元数据，不存报表行数据）
		 * --------------------------------------------------------- */

		_cbx: function () {
			if (!this._oCombo) {
				this._oCombo = { user: "", items: [], newSession: false, sending: false, sendErr: "" };
			}
			return this._oCombo;
		},

		_cbxKey: function () {
			return STORE_PREFIX + this._modelUserKey();
		},

		_cbxSave: function () {
			var c = this._cbx();
			var o = {
				newSession: !!c.newSession,
				items: c.items.map(function (it) {
					return {
						id: it.id, art: it.art, type: it.type, name: it.name,
						sid: it.sid, sess: it.sess, rows: it.rows, total: it.total,
						truncated: !!it.truncated, at: it.at
					};
				})
			};
			try { window.localStorage.setItem(this._cbxKey(), JSON.stringify(o)); } catch (e) { /* 本机写不下只影响刷新保留 */ }
		},

		/** 登录后（换账号）读本机记录，并探测后端是否部署了 ComboCreate */
		_cbxLoad: function () {
			var that = this;
			var c = this._cbx();
			var sUser = this._modelUserKey();
			if (c.user === sUser) {
				this._cbxRender();
				return;
			}
			var o = null;
			try { o = JSON.parse(window.localStorage.getItem(this._cbxKey()) || "null"); } catch (e) { o = null; }
			o = o && typeof o === "object" ? o : {};
			this._oCombo = c = {
				user: sUser,
				newSession: !!o.newSession,
				sending: false,
				sendErr: "",
				items: (Array.isArray(o.items) ? o.items : []).filter(function (it) {
					return it && it.art && (it.type === "REPORT_RESULT" || it.type === "FIORI_RESULT");
				}).slice(0, MAX_ITEMS).map(function (it) {
					return {
						id: it.id || ("x" + that._newSessionId().substring(0, 8)),
						art: String(it.art),
						type: it.type === "FIORI_RESULT" ? "FIORI_RESULT" : "REPORT_RESULT",
						name: String(it.name || "报表结果"),
						sid: String(it.sid || ""),
						sess: String(it.sess || ""),
						rows: parseInt(it.rows, 10) || 0,
						total: parseInt(it.total, 10) || parseInt(it.rows, 10) || 0,
						truncated: !!it.truncated,
						at: String(it.at || "")
					};
				})
			};
			this._cbxRender();
			Promise.resolve(ChatService.comboAvailable ? ChatService.comboAvailable() : false).then(function (b) {
				that._bCbxModel = !!b;
				if (that._oCombo === c) {
					that._cbxRender();
				}
			});
		},

		_cbxHasItems: function () {
			return (this._cbx().items || []).length > 0;
		},

		_cbxHasArt: function (sArt) {
			if (!sArt) { return false; }
			return (this._cbx().items || []).some(function (it) { return it.art === sArt; });
		},

		_cbxIndexByArt: function (sArt) {
			var a = this._cbx().items || [];
			for (var i = 0; i < a.length; i++) {
				if (a[i].art === sArt) { return i; }
			}
			return -1;
		},

		_cbxCurSid: function () {
			var oChat = this.getView && this.getView() && this.getView().getModel("chat");
			var oCtx = oChat && oChat.getProperty("/currentSession");
			return (oCtx && oCtx.id) || this._sMessagesSession || "";
		},

		_cbxSessTitle: function (sSid) {
			var oMeta = sSid && this._findSession ? this._findSession(sSid) : null;
			var s = oMeta && oMeta.Title ? oMeta.Title : "";
			if (!s && this.getView && this.getView() && this.getView().getModel("session")) {
				s = this.getView().getModel("session").getProperty("/title") || "";
			}
			return this._stripRolePrefix ? this._stripRolePrefix(s) : s;
		},

		/* ---------------------------------------------------------
		 * 勾选 / 移出 / 清空
		 * --------------------------------------------------------- */

		/**
		 * 点击结果卡上的「+ 一起分析」/「已选 ✓」：仅接受正式报表结果，重复点击即移出。
		 */
		_cbxAddFromEntry: function (oEntry, oDs, iDs) {
			var c = this._cbx();
			if (this._bCbxModel === false) {
				MessageToast.show("后端未启用多报表一起分析");
				return;
			}
			var bFormal = !!(oEntry && oEntry.localResult && oEntry.artifactId && !oEntry.combo &&
				(iDs === 0 || iDs === null || iDs === undefined));
			if (!bFormal) {
				MessageToast.show("只有正式的报表结果才能一起分析");
				return;
			}
			if (oEntry.fiori && !oEntry.fiori.analyzable) {
				MessageToast.show("这张报表未开放模型分析，不能加入一起分析");
				return;
			}
			if (!oDs || !(oDs.columns || []).length || !(oDs.rows || []).length) {
				MessageToast.show("这份报表没有数据，不能加入一起分析");
				return;
			}
			var sArt = String(oEntry.artifactId);
			var iDup = this._cbxIndexByArt(sArt);
			if (iDup >= 0) {
				c.items.splice(iDup, 1);
				c.sendErr = "";
				this._cbxSave();
				this._cbxRender();
				MessageToast.show("已从一起分析移出");
				return;
			}
			if (c.items.length >= MAX_ITEMS) {
				MessageToast.show("最多同时选 " + MAX_ITEMS + " 份报表，请先移出一份");
				return;
			}
			var sSid = (oEntry.fiori && oEntry.fiori.sessionId) || this._cbxCurSid();
			c.items.push({
				id: "x" + this._newSessionId().substring(0, 8),
				art: sArt,
				type: oEntry.fiori ? "FIORI_RESULT" : "REPORT_RESULT",
				name: oDs.name || "报表结果",
				sid: sSid,
				sess: this._cbxSessTitle(sSid),
				rows: oDs.rows.length,
				total: oDs.total || oDs.totalRows || oDs.rows.length,
				truncated: !!oDs.truncated,
				at: Formatter.formatTime("")
			});
			c.sendErr = "";
			this._cbxSave();
			this._cbxRender();
		},

		_cbxToggleSessionReport: function (sArt) {
			var c = this._cbx();
			var iDup = this._cbxIndexByArt(sArt);
			if (iDup >= 0) {
				c.items.splice(iDup, 1);
				c.sendErr = "";
				this._cbxSave();
				this._cbxRender();
				return;
			}
			var oHit = this._cbxSessionReports().filter(function (r) { return r.art === sArt; })[0];
			if (!oHit) { return; }
			if (c.items.length >= MAX_ITEMS) {
				MessageToast.show("最多同时选 " + MAX_ITEMS + " 份报表，请先移出一份");
				return;
			}
			c.items.push({
				id: "x" + this._newSessionId().substring(0, 8),
				art: oHit.art,
				type: oHit.type,
				name: oHit.name,
				sid: oHit.sid,
				sess: oHit.sess,
				rows: oHit.rows,
				total: oHit.total,
				truncated: oHit.truncated,
				at: Formatter.formatTime("")
			});
			c.sendErr = "";
			this._cbxSave();
			this._cbxRender();
		},

		_cbxRemove: function (sId) {
			var c = this._cbx();
			var aBefore = c.items.length;
			c.items = c.items.filter(function (it) { return it.id !== sId; });
			if (c.items.length !== aBefore) {
				c.sendErr = "";
				this._cbxSave();
				this._cbxRender();
			}
		},

		_cbxClear: function () {
			var c = this._cbx();
			if (!c.items.length && !c.sendErr) { return; }
			c.items = [];
			c.sendErr = "";
			this._cbxSave();
			this._cbxRender();
		},

		/** 扫描当前会话消息里的全部可选正式报表（供 Popover 快捷勾选） */
		_cbxSessionReports: function () {
			var oChat = this.getView && this.getView() && this.getView().getModel("chat");
			var aMsgs = (oChat && oChat.getProperty("/messages")) || [];
			var sSid = this._cbxCurSid();
			var sSess = this._cbxSessTitle(sSid);
			var mSeen = {};
			var aOut = [];
			aMsgs.forEach(function (m) {
				if (!m || !m.localResult || !m.artifactId || m.combo || mSeen[m.artifactId]) {
					return;
				}
				if (m.fiori && !m.fiori.analyzable) {
					return;
				}
				var oDs = m.analysis && m.analysis.datasets && m.analysis.datasets[0];
				if (!oDs || !(oDs.rows || []).length) {
					return;
				}
				mSeen[m.artifactId] = true;
				aOut.push({
					art: String(m.artifactId),
					type: m.fiori ? "FIORI_RESULT" : "REPORT_RESULT",
					name: oDs.name || "报表结果",
					sid: (m.fiori && m.fiori.sessionId) || sSid,
					sess: sSess,
					rows: oDs.rows.length,
					total: oDs.total || oDs.totalRows || oDs.rows.length,
					truncated: !!oDs.truncated
				});
			});
			return aOut;
		},

		/* ---------------------------------------------------------
		 * 输入框附件条 & 顶栏 Popover 渲染
		 * --------------------------------------------------------- */

		_cbxBindHosts: function () {
			if (this._bCbxHostsWired || !this.byId) { return; }
			var that = this;
			var fnWire = function (sId) {
				var oCtrl = that.byId(sId);
				if (oCtrl && oCtrl.addEventDelegate) {
					oCtrl.addEventDelegate({
						onAfterRendering: function () {
							that._cbxRenderStripDom(oCtrl.getDomRef());
						}
					});
				}
			};
			fnWire("comboAttachHero");
			fnWire("comboAttachDock");
			var oMsgList = this.byId("msgList");
			if (oMsgList && oMsgList.attachUpdateFinished) {
				oMsgList.attachUpdateFinished(this._cbxSyncButtons, this);
			}
			this._bCbxHostsWired = true;
		},

		_cbxStripHtml: function () {
			var c = this._cbx();
			if (this._bCbxModel === false || (!c.items.length && !c.sendErr)) {
				return "";
			}
			var sCurSid = this._cbxCurSid();
			var aPills = c.items.map(function (it) {
				var bCross = !!(it.sid && sCurSid && it.sid !== sCurSid);
				var sRows = it.truncated && it.total > it.rows
					? fmtInt(it.rows) + "/" + fmtInt(it.total) + "行"
					: fmtInt(it.total || it.rows) + "行";
				var sTip = it.name + " · " + (it.type === "FIORI_RESULT" ? "Fiori" : "报表执行") +
					" · " + sRows + (it.truncated ? "（后端已截断）" : "") +
					(bCross ? " · 来自其他会话" + (it.sess ? "「" + it.sess + "」" : "") + "（点击跳转）" : "");
				var sBody = bCross
					? '<button type="button" class="cbxPillMain cbxPillLink" data-cact="goto" data-sid="' + esc(it.sid) + '" title="' + esc(sTip) + '">' +
						'<span class="cbxCross" aria-hidden="true">↗</span>' +
						'<span class="cbxPillName">' + esc(it.name) + '</span>' +
						'<span class="cbxPillMeta">' + esc(sRows) + '</span></button>'
					: '<span class="cbxPillMain" title="' + esc(sTip) + '">' +
						'<span class="cbxPillName">' + esc(it.name) + '</span>' +
						'<span class="cbxPillMeta">' + esc(sRows) + '</span></span>';
				return '<span class="cbxPill' + (bCross ? " cbxPillCross" : "") + (it.truncated ? " cbxPillTrunc" : "") + '">' +
					sBody +
					'<button type="button" class="cbxPillX" data-cact="remove" data-id="' + esc(it.id) + '" title="移出">' + ICON.close + "</button></span>";
			});
			var sHtml = '<div class="cbxStripRow">' +
				'<span class="cbxStripLbl"><span class="cbxStripIco">' + ICON.stack + '</span>一起分析</span>' +
				'<div class="cbxPills">' + aPills.join("") +
				'<button type="button" class="cbxAddBtn" data-cact="open-pop" title="从本会话快速勾选其他报表">+ 本会话报表</button></div>' +
				(c.newSession ? '<button type="button" class="cbxNewTag" data-cact="open-pop" title="将在新会话中提问，点击可调整">新会话</button>' : "") +
				'<button type="button" class="cbxClearBtn" data-cact="clear" title="清空已选报表">清空</button></div>';

			if (c.sending) {
				sHtml += '<div class="cbxStripBusy"><span class="cbxSpin"></span><span>正在准备多报表上下文，完成后自动发送…</span></div>';
			} else if (c.sendErr) {
				sHtml += '<div class="cbxStripErr"><span>准备失败：' + esc(c.sendErr) +
					'</span><button type="button" class="cbxLink" data-cact="clear-err">忽略</button></div>';
			} else if (c.items.length === 1) {
				sHtml += '<div class="cbxStripHint">再点 1 份报表上的「+ 一起分析」就能跨表对比，或直接就这份报表提问</div>';
			} else if (c.items.length >= 2) {
				sHtml += '<div class="cbxQuickRow">' + QUICK_PROMPTS.map(function (q) {
					return '<button type="button" class="cbxQuickChip" data-cact="quick" data-q="' + esc(q.text) + '">' + esc(q.label) + "</button>";
				}).join("") + "</div>";
			}
			return sHtml;
		},

		_cbxRenderStripDom: function (oDom) {
			if (!oDom) { return; }
			var that = this;
			if (!oDom._cbxBound) {
				oDom._cbxBound = true;
				oDom.addEventListener("click", function (e) {
					var oEl = e.target && e.target.closest ? e.target.closest("[data-cact]") : null;
					if (oEl) {
						that._cbxAction(oEl);
					}
				});
			}
			var sHtml = this._cbxStripHtml();
			if (!sHtml) {
				oDom.className = "cbxStrip cbxStripHidden";
				oDom.innerHTML = "";
			} else {
				oDom.className = "cbxStrip";
				oDom.innerHTML = sHtml;
			}
		},

		_cbxRender: function () {
			this._cbxBindHosts();
			var c = this._cbx();
			var n = c.items.length;
			var bAvail = this._bCbxModel !== false;
			if (typeof document !== "undefined" && document.body && document.body.classList) {
				document.body.classList.toggle("cbxOff", !bAvail);
			}
			var oToggle = this.byId && this.byId("comboToggle");
			if (oToggle) {
				if (oToggle.setVisible) { oToggle.setVisible(bAvail); }
				if (oToggle.setText) { oToggle.setText(n ? String(n) : ""); }
				if (oToggle.toggleStyleClass) { oToggle.toggleStyleClass("comboToggleOn", n > 0); }
			}
			var oHero = this.byId && this.byId("comboAttachHero");
			var oDock = this.byId && this.byId("comboAttachDock");
			this._cbxRenderStripDom(oHero && oHero.getDomRef && oHero.getDomRef());
			this._cbxRenderStripDom(oDock && oDock.getDomRef && oDock.getDomRef());
			this._cbxSyncButtons();
			if (this._oCbxPop && this._oCbxPop.isOpen && this._oCbxPop.isOpen()) {
				this._cbxRenderPop();
			}
		},

		/** 同步消息流里每张报表卡上「+ 一起分析」/「已选 ✓」按钮状态 */
		_cbxSyncButtons: function () {
			if (typeof document === "undefined" || !document.querySelectorAll) { return; }
			var that = this;
			var aBtns = document.querySelectorAll(".dtCombo[data-art]");
			Array.prototype.forEach.call(aBtns, function (oBtn) {
				var bOn = that._cbxHasArt(oBtn.getAttribute("data-art"));
				oBtn.classList.toggle("dtComboOn", bOn);
				oBtn.textContent = bOn ? "已选 ✓" : "+ 一起分析";
				oBtn.title = bOn ? "点击移出一起分析" : "选入输入框上方，和其他报表一起发给模型分析";
			});
		},

		onToggleCombo: function (oEvent) {
			if (this._bCbxModel === false) {
				MessageToast.show("后端未启用多报表一起分析");
				return;
			}
			var oAnchor = (oEvent && oEvent.getSource && oEvent.getSource()) || (this.byId && this.byId("comboToggle"));
			if (this._oCbxPop && this._oCbxPop.isOpen && this._oCbxPop.isOpen()) {
				this._oCbxPop.close();
				return;
			}
			this._cbxOpenPopover(oAnchor);
		},

		_cbxOpenPopover: function (oAnchor) {
			var that = this;
			if (!oAnchor) { return; }
			if (!this._oCbxPop) {
				this._oCbxPopHtml = new CoreHTML({
					content: '<div class="cbxPop"></div>',
					preferDOM: true,
					sanitizeContent: false
				});
				this._oCbxPopHtml.addEventDelegate({
					onAfterRendering: function () {
						that._cbxRenderPop();
					}
				});
				this._oCbxPop = new Popover({
					showHeader: false,
					placement: "Auto",
					contentWidth: "21.5rem",
					content: [this._oCbxPopHtml]
				}).addStyleClass("cbxPopover");
				if (this.getView && this.getView()) {
					this.getView().addDependent(this._oCbxPop);
				}
			}
			this._oCbxPop.openBy(oAnchor);
			this._cbxRenderPop();
		},

		_cbxRenderPop: function () {
			var oDom = this._oCbxPopHtml && this._oCbxPopHtml.getDomRef && this._oCbxPopHtml.getDomRef();
			if (!oDom) { return; }
			var that = this;
			if (!oDom._cbxPopBound) {
				oDom._cbxPopBound = true;
				oDom.addEventListener("click", function (e) {
					var oEl = e.target && e.target.closest ? e.target.closest("[data-cact]") : null;
					if (oEl && oEl.tagName !== "INPUT") {
						that._cbxAction(oEl);
					}
				});
				oDom.addEventListener("change", function (e) {
					if (e.target && e.target.getAttribute("data-cact") === "new-sess") {
						that._cbx().newSession = !!e.target.checked;
						that._cbxSave();
						that._cbxRender();
					}
				});
			}
			oDom.innerHTML = this._cbxPopBodyHtml();
		},

		_cbxPopBodyHtml: function () {
			var c = this._cbx();
			var sCurSid = this._cbxCurSid();
			var aSess = this._cbxSessionReports();
			var s = '<div class="cbxPopHead">' +
				'<span class="cbxPopTitle"><span class="cbxStripIco">' + ICON.stack + "</span>已选报表（" + c.items.length + "/" + MAX_ITEMS + "）</span>" +
				'<button type="button" class="cbxPopClose" data-cact="close-pop" title="关闭">' + ICON.close + "</button></div>";

			s += '<div class="cbxPopSec">';
			if (!c.items.length) {
				s += '<div class="cbxPopEmpty">还没选报表。在报表结果卡上点「+ 一起分析」，或直接从下方勾选本会话报表。</div>';
			} else {
				s += '<div class="cbxPopList">' + c.items.map(function (it, i) {
					var bCross = !!(it.sid && sCurSid && it.sid !== sCurSid);
					var sMeta = (it.type === "FIORI_RESULT" ? "Fiori" : "报表") + " · " + fmtInt(it.total || it.rows) + " 行" +
						(it.truncated ? "（已截断）" : "");
					return '<div class="cbxPopItem"><span class="cbxCardNo">' + (i + 1) + '</span><div class="cbxPopInfo">' +
						'<div class="cbxPopName" title="' + esc(it.name) + '">' + esc(it.name) + "</div>" +
						'<div class="cbxPopMeta">' + esc(sMeta) +
						(bCross ? ' · <button type="button" class="cbxLink" data-cact="goto" data-sid="' + esc(it.sid) + '">来自「' + esc(it.sess || "其他会话") + '」↗</button>' : "") +
						"</div></div>" +
						'<button type="button" class="cbxPopX" data-cact="remove" data-id="' + esc(it.id) + '" title="移出">' + ICON.close + "</button></div>";
				}).join("") + "</div>";
			}
			s += "</div>";

			if (aSess.length) {
				var that = this;
				s += '<div class="cbxPopSec cbxPopSecLine"><div class="cbxPopSub">本会话可用报表（点击勾选）</div><div class="cbxPopSess">' +
					aSess.map(function (r) {
						var bOn = that._cbxHasArt(r.art);
						return '<button type="button" class="cbxPopPick' + (bOn ? " is-on" : "") + '" data-cact="toggle-sess" data-art="' + esc(r.art) + '">' +
							'<span class="cbxPopPickName">' + esc(r.name) + '</span>' +
							'<span class="cbxPopPickMeta">' + esc(fmtInt(r.total) + "行") + '</span>' +
							'<span class="cbxPopPickSt">' + (bOn ? "已选 ✓" : "+ 选入") + "</span></button>";
					}).join("") + "</div></div>";
			}

			s += '<div class="cbxPopFoot">' +
				'<label class="cbxCheck"><input type="checkbox" data-cact="new-sess"' + (c.newSession ? " checked" : "") + "/><span>在新会话中提问</span></label>" +
				(c.items.length ? '<button type="button" class="cbxLink cbxLinkDanger" data-cact="clear">清空已选</button>' : "") +
				"</div>";
			return s;
		},

		_cbxAction: function (oEl) {
			var sAct = oEl.getAttribute("data-cact");
			if (sAct === "remove") {
				this._cbxRemove(oEl.getAttribute("data-id"));
			} else if (sAct === "clear") {
				this._cbxClear();
			} else if (sAct === "clear-err") {
				this._cbx().sendErr = "";
				this._cbxRender();
			} else if (sAct === "goto") {
				if (this._oCbxPop && this._oCbxPop.isOpen && this._oCbxPop.isOpen()) {
					this._oCbxPop.close();
				}
				this._cbxGoto(oEl.getAttribute("data-sid"));
			} else if (sAct === "open-pop") {
				this._cbxOpenPopover(this.byId && this.byId("comboToggle"));
			} else if (sAct === "close-pop") {
				if (this._oCbxPop && this._oCbxPop.close) { this._oCbxPop.close(); }
			} else if (sAct === "toggle-sess") {
				this._cbxToggleSessionReport(oEl.getAttribute("data-art"));
			} else if (sAct === "quick") {
				var sQ = oEl.getAttribute("data-q") || "";
				var oChat = this.getView && this.getView() && this.getView().getModel("chat");
				if (oChat && sQ) {
					oChat.setProperty("/input", sQ);
					var oInp = this.byId && this.byId(oChat.getProperty("/heroVisible") ? "heroInput" : "msgInput");
					if (oInp && oInp.focus) { oInp.focus(); }
				}
			}
		},

		/* ---------------------------------------------------------
		 * 发送拦截：已选报表直接作为上下文发送（不再开确认卡或双草稿）
		 * --------------------------------------------------------- */

		/**
		 * App.controller.onSend 在已选 >= 1 份报表时调用。
		 * @param {string} sText 用户已输入的问题
		 * @returns {boolean|Promise} true/Promise = 本方法已接管发送；false = 已转成本会话单表聚焦，交给原 onSend 继续
		 */
		_cbxSendAttached: function (sText) {
			var that = this;
			var c = this._cbx();
			if (!c.items.length) { return false; }
			if (c.sending) { return true; }

			var oChat = this.getView().getModel("chat");
			var oCtx = oChat.getProperty("/currentSession") || {};

			// 只选了 1 份报表：同会话 Agent 直接设为聚焦并照常发；跨会话则提示再选 1 份或点胶囊回原会话
			if (c.items.length === 1) {
				var oOnly = c.items[0];
				if (!c.newSession && oCtx.mode === "AGENT" && oCtx.id && (!oOnly.sid || oOnly.sid === oCtx.id)) {
					this._mFocusArt = this._mFocusArt || {};
					this._mFocusArt[oCtx.id] = oOnly.art;
					c.items = [];
					c.sendErr = "";
					this._cbxSave();
					this._cbxRender();
					return false;
				}
				MessageToast.show("至少选 2 份报表才能跨会话一起分析，或点胶囊回到原会话提问");
				return true;
			}

			if (this._bCbxModel === false) {
				MessageToast.show("后端未启用多报表一起分析（缺少 ComboCreate 接口）");
				return true;
			}

			var bNew = !!c.newSession || oCtx.mode !== "AGENT" || !oCtx.id;
			if (!bNew) {
				if (this._skillSendReady && !this._skillSendReady()) { return true; }
				if (/^\/[^\n]*$/.test(sText) && this._skillModel && this._skillModel().getProperty("/canPick")) {
					this._openSkills(this.byId(oChat.getProperty("/heroVisible") ? "heroInput" : "msgInput"), true);
					return true;
				}
			}

			if (this._syncModelList) { this._syncModelList(); }
			if (!oChat.getProperty("/currentModel")) {
				MessageToast.show(this._rb().getText("modelPickEmpty"));
				return true;
			}

			var aAttached = c.items.slice();
			var sTargetSid = bNew ? this._newSessionId() : oCtx.id;
			var oSpec = {
				mode: "SIDE",
				title: ("多报表分析：" + aAttached.map(function (it) { return it.name; }).join(" + ")).substring(0, 120),
				sources: aAttached.map(function (it) {
					return { artifactId: it.art, type: it.type || "REPORT_RESULT", name: it.name };
				})
			};

			c.sending = true;
			c.sendErr = "";
			this._cbxRender();

			return ChatService.comboCreate({
				sessionId: sTargetSid,
				spec: oSpec,
				clientRequestId: this._newSessionId()
			}).then(function (oCr) {
				if (that._oCombo !== c) { return; }
				c.sending = false;
				c.items = [];
				c.sendErr = "";
				that._cbxSave();

				if (bNew) {
					that._sStreamToken = "";
					oChat.setProperty("/workspaceMode", "AGENT");
					that._setSessionContext({ id: sTargetSid, mode: "AGENT", agentType: "AUTO", status: "RUNNING", draft: "" });
					that._aAllSessions = that._aAllSessions || [];
					that._ensureSessionEntry(sTargetSid, (oCr && oCr.label) || oSpec.title || "多报表分析", "AGENT", "AUTO", "RUNNING");
					that._setViewLayout(true);
					that._applyWorkspaceChrome();
					if (that._applySessionFilter) {
						that._applySessionFilter();
					}
				}

				that._cbxMarkFioriConsented(aAttached);
				that._cbxPushResult(oCr, sTargetSid);
				that._mFocusArt = that._mFocusArt || {};
				that._mFocusArt[sTargetSid] = (oCr && oCr.artifactId) || "";
				that._cbxRender();

				if (that._flySendPlane) { that._flySendPlane(); }
				that._sendAgentMessage(sText, { comboMeta: "已附带 " + aAttached.length + " 份报表" });
			}).catch(function (e) {
				if (that._oCombo !== c) { return; }
				c.sending = false;
				c.sendErr = (e && e.message) || String(e);
				that._cbxRender();
				MessageToast.show("多报表准备失败：" + c.sendErr);
			});
		},

		/** 后端 ComboCreate 对用户勾选的 Fiori 来源已置 ANALYZED='X'，前端同步把同会话对应结果卡闸门切为已开放 */
		_cbxMarkFioriConsented: function (aAttached) {
			var oChat = this.getView && this.getView() && this.getView().getModel("chat");
			if (!oChat || !this._fioriGateHtml) { return; }
			var mArt = {};
			(aAttached || []).forEach(function (it) {
				if (it.type === "FIORI_RESULT" && it.art) { mArt[it.art] = true; }
			});
			var aMsgs = oChat.getProperty("/messages") || [];
			aMsgs.forEach(function (m, idx) {
				if (m && m.fiori && mArt[m.fiori.artifactId] && m.fiori.state !== "sent") {
					m.fiori.state = "sent";
					oChat.setProperty("/messages/" + idx + "/runHtml", this._fioriGateHtml(m));
				}
			}, this);
		},

		/* ---------------------------------------------------------
		 * 对话内组合卡渲染（兼容 V3.0 轻名片包 & 历史 JOIN/APPEND 组合结果）
		 * --------------------------------------------------------- */

		/**
		 * 组合结果 → 对话卡片。
		 *  · V3.0 轻名片包（mode=SIDE 且 summaryJson.perSource 存在或无合并行）：渲染紧凑「多报表上下文」来源卡（不画空表格）
		 *  · 历史 JOIN/APPEND/旧 SIDE 组合结果：仍复用 _pushReportResult 画完整数据表 + 图表/导出 + 来源卡
		 */
		_cbxPushResult: function (oCr, sSid, oMore) {
			var that = this;
			oCr = oCr || {};
			var aSrc = [], oSum = {}, aCols = [], aRows = [];
			try { aSrc = JSON.parse(oCr.sourcesJson || "[]") || []; } catch (e) { aSrc = []; }
			try { oSum = JSON.parse(oCr.summaryJson || "{}") || {}; } catch (e) { oSum = {}; }
			try { aCols = (JSON.parse(oCr.schemaJson || "{}") || {}).columns || []; } catch (e) { aCols = []; }
			try { aRows = JSON.parse(oCr.rowsJson || "[]") || []; } catch (e) { aRows = []; }

			var bBundle = oCr.mode === "SIDE" && (Array.isArray(oSum.perSource) || (!aCols.length && !aRows.length));
			if (bBundle) {
				var sTargetSid = sSid || this._sMessagesSession;
				var oState = this._sessionMessageState(sTargetSid);
				if (!oState) { return null; }
				var sArt = (oCr.artifactId && oCr.artifactId !== "undefined") ? String(oCr.artifactId) : "";
				if (sArt && !(oMore && oMore.noAppend)) {
					var oSame = (oState.messages || []).filter(function (m) { return m.artifactId === sArt; })[0];
					if (oSame) { return oSame; }
				}
				var iTotal = parseInt(oSum.rowsAll, 10) || parseInt(oSum.totalRows, 10) || parseInt(oCr.rowCount, 10) || 0;
				var bSampleAll = !!(oSum.sampleAll || (Array.isArray(oSum.perSource) && oSum.perSource.length &&
					oSum.perSource.every(function (p) { return p && p.sampleAll; })));
				var sText = "已附带 " + aSrc.length + " 份报表供模型一起分析（合计 " + fmtInt(iTotal) + " 行，" +
					(bSampleAll ? "全量数据已就绪" : "首轮发送概况与统计，模型可按需查阅任一报表全量明细或后台对齐核对") + "）。";
				var oEntry = this._buildEntry("assistant", sText, (oMore && oMore.time) || "", "");
				oEntry.localResult = true;
				oEntry.artifactId = sArt;
				if (oState.mode === "AGENT" && this._rb) {
					oEntry.sender = this._rb().getText("agentSender");
				}
				oEntry.combo = {
					bundle: true,
					sources: aSrc,
					mode: "SIDE",
					note: oSum.note || ""
				};
				oEntry.runHtml = this._cbxCardHtml(oEntry);
				if (!(oMore && oMore.noAppend)) {
					this._appendSessionEntry(sTargetSid, oEntry);
					if (this._rrRememberResult) {
						this._rrRememberResult(sTargetSid, {
							artifactId: sArt,
							type: "COMBO_RESULT",
							runId: oCr.comboId || sArt,
							label: oCr.label || "多报表分析",
							rowCount: iTotal
						});
					}
				}
				return oEntry;
			}

			var sMode = { APPEND: "追加", JOIN: "关联", SIDE: "并排" }[oCr.mode] || "";
			return this._pushReportResult(oCr, oCr.comboId || oCr.artifactId, {
				sessionId: sSid,
				noAppend: !!(oMore && oMore.noAppend),
				time: oMore && oMore.time,
				artType: "COMBO_RESULT",
				text: function (iTotal, oDs) {
					return "组合结果「" + (oCr.label || "") + "」：" + aSrc.length + " 份结果" + sMode + "，共 " + iTotal + " 行" +
						(oDs.rows.length < iTotal ? "（这里显示前 " + oDs.rows.length + " 行）" : "") +
						(aSrc.some(function (src) { return src.truncated; }) ? "。部分来源不完整，统计仅覆盖已参与组合的行" :
							(oCr.truncated === "X" ? "。统计覆盖全部参与行，组合明细只保存了一部分" : "。统计由后端按全部参与行计算")) + "。";
				},
				decorate: function (oE) {
					oE.combo = { sources: aSrc, mode: oCr.mode, note: oSum.note || "", reconcile: oSum.reconcile || null };
					var oDs0 = oE.analysis && oE.analysis.datasets && oE.analysis.datasets[0];
					if (oDs0 && oSum.reconcile) {
						oDs0.reconcile = Object.assign({ sources: aSrc }, oSum.reconcile);
					}
					oE.runHtml = that._cbxCardHtml(oE);
				}
			});
		},

		/** 组合结果卡 / 多报表上下文卡的来源清单（可点开原会话） */
		_cbxCardHtml: function (oEntry) {
			var o = oEntry.combo || {};
			var sHead = o.bundle ? "一起分析的报表" : "来源";
			var s = '<div class="cbxCard' + (o.bundle ? " cbxCardBundle" : "") + '" data-uid="' + esc(oEntry.uid) + '">' +
				'<div class="cbxCardHead"><span class="cbxIco cbxIcoAcc">' + ICON.stack + "</span>" + sHead + "</div>" +
				'<div class="cbxCardList">';
			(o.sources || []).forEach(function (src, i) {
				var sRows = src.truncated
					? "存储 " + fmtInt(src.stored) + " 行 / 共 " + fmtInt(src.total) + " 行（已截断）"
					: fmtInt(src.stored || src.total) + " 行";
				s += '<div class="cbxCardSrc"><span class="cbxCardNo">' + (i + 1) + "</span>" +
					(src.sessionId
						? '<button type="button" class="cbxLink" data-act="combo-goto" data-sid="' + esc(src.sessionId) + '" title="打开来源会话">' + esc(src.name) + "</button>"
						: "<span>" + esc(src.name) + "</span>") +
					'<span class="cbxMeta">' + esc((src.type === "FIORI_RESULT" ? "Fiori" : "报表执行") + " · " + sRows) + "</span></div>";
			});
			s += "</div>" + (o.note ? '<div class="cbxNote">' + esc(o.note) + "</div>" : "") + "</div>";
			return s;
		},

		/** 点来源：打开那个会话 */
		_cbxGoto: function (sSid) {
			var oMeta = sSid && this._findSession(sSid);
			if (!oMeta) {
				MessageToast.show("来源会话已不在列表里");
				return;
			}
			this._restoreWorkspaceBySession(oMeta);
			this._loadHistoryFor(sSid, oMeta.Mode === "AGENT");
		},

		/* ---------------------------------------------------------
		 * 报表接力（参数卡带入上一份结果 → 快捷一起分析）
		 * --------------------------------------------------------- */

		_rlKey: function () {
			return "zaiChat.relay.v1." + this._modelUserKey();
		},

		_rlAll: function () {
			try { return JSON.parse(window.localStorage.getItem(this._rlKey()) || "{}") || {}; } catch (e) { return {}; }
		},

		_rlRemember: function (sRunId, oAsk) {
			var m = (oAsk && oAsk.prefill) || {};
			var sPid = Object.keys(m).filter(function (k) { return m[k] && m[k].source_artifact; })[0];
			if (!sRunId || !sPid) {
				return;
			}
			var p = m[sPid];
			var o = this._rlAll();
			o[sRunId] = {
				srcArt: String(p.source_artifact), srcCol: String(p.source_column || ""), srcShort: String(p.source_short || ""),
				srcLabel: String(p.source_label || ""), srcRun: String(p.source_run || ""), param: sPid, count: p.count || 0, at: Date.now()
			};
			var aIds = Object.keys(o).sort(function (a, b) { return (o[b].at || 0) - (o[a].at || 0); });
			aIds.slice(50).forEach(function (k) { delete o[k]; });
			try { window.localStorage.setItem(this._rlKey(), JSON.stringify(o)); } catch (e) { /* 存不下：只是刷新后没有按钮 */ }
		},

		_rlOf: function (sRunId) {
			return (sRunId && this._rlAll()[sRunId]) || null;
		},

		/** 「和结果 X 一起分析」：把来源报表和当前报表直接加入输入框附件条，无需手工配置关联列 */
		_cbxRelayJoin: function (oEntry) {
			var that = this;
			var r = oEntry && oEntry.relay;
			var oDs = oEntry && oEntry.analysis && (oEntry.analysis.datasets || [])[0];
			if (!r || !oDs || !oEntry.artifactId) {
				return;
			}
			if (this._bCbxModel === false) {
				MessageToast.show("后端未启用多报表一起分析");
				return;
			}
			var c = this._cbx();
			var aRest = c.items.filter(function (it) { return it.art !== r.srcArt && it.art !== oEntry.artifactId; });
			if (aRest.length + 2 > MAX_ITEMS) {
				MessageToast.show("最多同时选 " + MAX_ITEMS + " 份报表，请先移出几份");
				return;
			}
			MessageToast.show("正在准备结果 " + (r.srcShort || "") + "…");
			return ChatService.getReportResult(r.srcArt).then(function (oRes) {
				if (!oRes || (!oRes.rowsJson && !oRes.schemaJson && !oRes.rowCount)) {
					throw new Error((oRes && oRes.message) || "结果已失效");
				}
				var oSrcDs = that._rptDataset(oRes, r.srcRun);
				var sSid = that._cbxCurSid();
				var sSess = that._cbxSessTitle(sSid);
				var fnItem = function (sName, sArt, oD) {
					return {
						id: "x" + that._newSessionId().substring(0, 8),
						art: String(sArt),
						type: "REPORT_RESULT",
						name: sName || "报表结果",
						sid: sSid,
						sess: sSess,
						rows: (oD && oD.rows) ? oD.rows.length : 0,
						total: (oD && (oD.total || oD.totalRows || (oD.rows && oD.rows.length))) || 0,
						truncated: !!(oD && oD.truncated),
						at: Formatter.formatTime("")
					};
				};
				var itSrc = fnItem(r.srcLabel || oSrcDs.name, r.srcArt, oSrcDs);
				var itTgt = fnItem(oDs.name || "结果", oEntry.artifactId, oDs);
				c.items = [itSrc, itTgt].concat(aRest);
				c.sendErr = "";
				that._cbxSave();
				that._cbxRender();
				var oChat = that.getView && that.getView() && that.getView().getModel("chat");
				var oInp = that.byId && that.byId(oChat && oChat.getProperty("/heroVisible") ? "heroInput" : "msgInput");
				if (oInp && oInp.focus) { oInp.focus(); }
				MessageToast.show(r.srcCol
					? "已加入一起分析，可直接围绕「" + r.srcCol + "」提问对比"
					: "已将两份报表加入一起分析，直接输入问题即可");
			}).catch(function (e) {
				MessageToast.show("取不回来源结果：" + ((e && e.message) || String(e)));
			});
		}
	};
});
