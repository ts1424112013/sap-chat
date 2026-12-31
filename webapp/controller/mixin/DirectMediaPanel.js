sap.ui.define([
	"zai/chat/utils/Toast",
	"zai/chat/service/ChatService",
	"zai/chat/service/DirectLlmService",
	"zai/chat/utils/Formatter"
], function (MessageToast, ChatService, DirectLlmService, Formatter) {
	"use strict";

	/**
	 * =====================================================================
	 * App 控制器拆分块：图片粘贴上传（视觉识别） + 前端直连流式模型
	 * =====================================================================
	 *  · _img*：支持输入框 Ctrl+V / Cmd+V 粘贴截屏、拖拽或按钮选图、缩略图预览与移除、气泡展示
	 *  · _dl*：支持开关前端直连模型（SSE 实时流式）、自定义直连地址/API Key/模型覆写、
	 *          普通对话真流式渲染（思考 + 正文 rAF 节流直写 DOM）及完成后回写 SAP 会话
	 * 方法名统一 _img / _dl / onPickImages / onToggleDirectLlm 前缀。
	 * =====================================================================
	 */

	function esc(s) {
		return Formatter.escapeHtml(s == null ? "" : String(s));
	}

	return {

		// =================================================================
		// 一、前端直连流式模型配置与开关
		// =================================================================

		_dlUser: function () {
			var oU = ChatService.getAppUser() || {};
			return oU.userId || "";
		},

		_dlInit: function () {
			var oChat = this.getView().getModel("chat");
			var oPref = DirectLlmService.getPrefs(this._dlUser());
			oChat.setProperty("/direct", {
				on: !!oPref.enabled,
				endpointUrl: oPref.endpointUrl || "",
				apiKey: oPref.apiKey || "",
				authType: oPref.authType || "",
				apiModel: oPref.apiModel || ""
			});
		},

		_dlActive: function () {
			var o = this.getView().getModel("chat").getProperty("/direct") || {};
			return !!o.on;
		},

		onToggleDirectLlm: function (oEvent) {
			var oSrc = oEvent && oEvent.getSource && oEvent.getSource();
			var bOn = oEvent && oEvent.getParameter && oEvent.getParameter("pressed") !== undefined
				? !!oEvent.getParameter("pressed")
				: (oEvent && oEvent.getParameter && oEvent.getParameter("state") !== undefined
					? !!oEvent.getParameter("state")
					: !(this.getView().getModel("chat").getProperty("/direct/on")));
			this._dlSetOn(bOn, oSrc);
		},

		_dlSetOn: function (bOn) {
			var oChat = this.getView().getModel("chat");
			var oCur = Object.assign({}, oChat.getProperty("/direct") || {}, { on: !!bOn });
			oChat.setProperty("/direct", oCur);
			DirectLlmService.savePrefs(this._dlUser(), {
				enabled: oCur.on,
				endpointUrl: oCur.endpointUrl,
				apiKey: oCur.apiKey,
				authType: oCur.authType,
				apiModel: oCur.apiModel
			});
			MessageToast.show(bOn
				? "已开启前端直连流式：模型将由浏览器直接请求并实时流式输出"
				: "已切回 SAP 后端转发模型");
		},

		onSaveDirectLlm: function () {
			var oChat = this.getView().getModel("chat");
			var oCur = oChat.getProperty("/direct") || {};
			var oSaved = DirectLlmService.savePrefs(this._dlUser(), {
				enabled: !!oCur.on,
				endpointUrl: oCur.endpointUrl,
				apiKey: oCur.apiKey,
				authType: oCur.authType,
				apiModel: oCur.apiModel
			});
			oChat.setProperty("/direct", {
				on: oSaved.enabled,
				endpointUrl: oSaved.endpointUrl,
				apiKey: oSaved.apiKey,
				authType: oSaved.authType,
				apiModel: oSaved.apiModel
			});
			MessageToast.show("前端直连模型设置已保存");
		},

		_dlModelMeta: function (sModelId) {
			var aModels = this.getView().getModel("chat").getProperty("/models") || [];
			var sTarget = String(sModelId || "").toUpperCase();
			return aModels.filter(function (m) {
				return m && String(m.ModelId || "").toUpperCase() === sTarget;
			})[0] || null;
		},

		_dlResolve: function (sModelId, bThinkOn, oServerDirect) {
			var sKbId = this._kbModelId ? this._kbModelId() : "";
			if (sKbId && String(sModelId || "").toUpperCase() === sKbId) {
				return { enabled: false, blockedKb: true };
			}
			var oCur = this.getView().getModel("chat").getProperty("/direct") || {};
			var oResolved = DirectLlmService.resolveConfig({
				user: this._dlUser(),
				prefs: {
					enabled: !!oCur.on,
					endpointUrl: oCur.endpointUrl,
					apiKey: oCur.apiKey,
					authType: oCur.authType,
					apiModel: oCur.apiModel
				},
				modelMeta: this._dlModelMeta(sModelId),
				serverDirect: oServerDirect || null,
				thinkOn: bThinkOn,
				thinkMode: ChatService.thinkModeOf ? ChatService.thinkModeOf(sModelId) : ""
			});
			return oResolved;
		},

		/**
		 * 对话模式前端直连 SSE 实时流式发送（同时支持纯文本与多模态图片）
		 */
		_dlSendChat: function (oSendArgs, oPending, iIdx, sSendToken, fnIsCurrent, fnFinish, fnSetError) {
			var that = this;
			var oChatModel = this.getView().getModel("chat");
			var oRB = this._rb();
			var bMock = ChatService.getMode() === "mock";
			var sAuth = ChatService._basicHeader ? ChatService._basicHeader() : "";
			var bThinkOn = oSendArgs.think === "X" || (oSendArgs.think !== "N" && ChatService.isThinkOn(oSendArgs.modelId));
			var oAbort = new AbortController();
			this._oDirectAbort = oAbort;

			var sSys = "你是「灵犀」，公司内部 SAP 智能业务助手。请用清晰简洁的中文回答用户问题；如用户附带了图片，请仔细识别图片中的信息（如报错截图、界面字段、料号、单据等）并结合 SAP 业务知识解答。";

			// 先尝试从 SAP 补全当前模型直连参数（若后端开启了 BRUN_DIRECT_KEY 或 /Models 未缓存完整字段）
			var pCfg = bMock
				? Promise.resolve(this._dlResolve(oSendArgs.modelId, bThinkOn, null))
				: DirectLlmService.fetchServerDirectCfg(oSendArgs.modelId, oSendArgs.think || "", sAuth).then(function (oSrv) {
					return that._dlResolve(oSendArgs.modelId, bThinkOn, oSrv);
				});

			var sLiveThink = "";
			var sLiveText = "";
			var bThinkFolded = false;
			var iRaf = 0;

			var fnPaint = function () {
				iRaf = 0;
				if (!fnIsCurrent()) { return; }
				if (sLiveThink && !bThinkFolded) {
					var oEntry = oChatModel.getProperty("/messages/" + iIdx);
					if (oEntry && oEntry.thinkState !== "live") {
						that._setThink(iIdx, { thinkState: "live", reasoning: sLiveThink, thinkShown: sLiveThink, thinkOpen: true });
					} else if (oEntry) {
						oEntry.reasoning = sLiveThink;
						oEntry.thinkShown = sLiveThink;
						var oTk = document.querySelector('[data-think-uid="' + oPending.uid + '"] .rsnText');
						if (oTk) {
							oTk.textContent = sLiveThink;
							var oBox = oTk.parentNode;
							if (oBox) {
								oBox.scrollTop = oBox.scrollHeight;
								oBox.classList.toggle("is-over", oBox.scrollHeight > oBox.clientHeight + 2);
							}
						}
					}
				}
				if (sLiveText) {
					if (sLiveThink && !bThinkFolded) {
						bThinkFolded = true;
						that._setThink(iIdx, { thinkState: "done", reasoning: sLiveThink, thinkOpen: false });
					}
					oChatModel.setProperty("/messages/" + iIdx + "/waiting", false);
					oChatModel.setProperty("/messages/" + iIdx + "/raw", sLiveText);
					var sHtml = Formatter.markdownToHtml(sLiveText);
					oChatModel.setProperty("/messages/" + iIdx + "/html", sHtml);
					var oBody = that._findMsgBodyCtrl(iIdx);
					if (oBody && oBody.getDomRef()) {
						oBody.getDomRef().innerHTML = Formatter.sanitizeHtml(sHtml + '<span class="typeCursor"></span>');
					}
				}
				if (that._isNearBottom && that._isNearBottom()) {
					that._scrollToBottom(true);
				}
			};
			var fnSchedulePaint = function () {
				if (!iRaf && typeof window !== "undefined" && window.requestAnimationFrame) {
					iRaf = window.requestAnimationFrame(fnPaint);
				} else if (!iRaf) {
					fnPaint();
				}
			};

			return pCfg.then(function (oDirectCfg) {
				return DirectLlmService.streamChat({
					config: oDirectCfg,
					// 旧消息和摘要没有可靠的来源标记，自定义端点只发当前轮。
					history: oDirectCfg.isCustomEndpoint ? [] : that._dlChatHistory(oPending.uid),
					question: oSendArgs.question,
					images: oSendArgs.images || [],
					systemPrompt: sSys,
					thinkOn: bThinkOn,
					mock: bMock,
					signal: oAbort.signal,
					onThinkDelta: function (sDelta) {
						if (!fnIsCurrent()) { return; }
						sLiveThink += sDelta;
						that._stopThinkingTicker();
						oChatModel.setProperty("/messages/" + iIdx + "/waiting", false);
						fnSchedulePaint();
					},
					onTextDelta: function (sDelta) {
						if (!fnIsCurrent()) { return; }
						sLiveText += sDelta;
						that._stopThinkingTicker();
						oChatModel.setProperty("/messages/" + iIdx + "/waiting", false);
						fnSchedulePaint();
					}
				});
			}).then(function (oRes) {
				if (iRaf && typeof window !== "undefined" && window.cancelAnimationFrame) {
					window.cancelAnimationFrame(iRaf);
					iRaf = 0;
				}
				if (that._oDirectAbort === oAbort) { that._oDirectAbort = null; }
				if (!fnIsCurrent()) {
					that._refreshSessions();
					return;
				}
				that._stopThinkingTicker();
				var sFinalAnswer = (oRes && oRes.answer) || sLiveText || oRB.getText("emptyAnswer");
				var sFinalThink = (oRes && oRes.reasoning) || sLiveThink || "";
				if (sFinalThink) {
					that._setThink(iIdx, { thinkState: "done", reasoning: sFinalThink, thinkOpen: false });
				} else if ((oChatModel.getProperty("/messages/" + iIdx) || {}).thinkState) {
					that._setThink(iIdx, { thinkState: "", reasoning: "", thinkShown: "", thinkOpen: false });
				}
				var sDoneMeta = oRes && oRes.elapsedMs
					? oRB.getText("chatElapsed", [(oRes.elapsedMs / 1000).toFixed(1)])
					: "";
				var sFinalHtml = Formatter.sanitizeHtml(Formatter.markdownToHtml(sFinalAnswer));
				oChatModel.setProperty("/messages/" + iIdx + "/waiting", false);
				oChatModel.setProperty("/messages/" + iIdx + "/raw", sFinalAnswer);
				oChatModel.setProperty("/messages/" + iIdx + "/html", sFinalHtml);
				oChatModel.setProperty("/messages/" + iIdx + "/meta", sDoneMeta);
				oChatModel.setProperty("/messages/" + iIdx + "/time", Formatter.formatTime(""));
				oChatModel.setProperty("/messages/" + iIdx + "/streaming", false);
				var oBody = that._findMsgBodyCtrl(iIdx);
				if (oBody && oBody.getDomRef()) {
					oBody.getDomRef().innerHTML = sFinalHtml;
				}
				// 落库：演示模式记本地，后端模式调 SAP /chat/save（静默兼容旧后端）
				var sStoreQ = oSendArgs.storageQuestion || oSendArgs.question || "";
				if (bMock && ChatService._mockRecordExchange) {
					ChatService._mockRecordExchange({
						sessionId: oSendArgs.sessionId, question: sStoreQ, modelId: oSendArgs.modelId, scene: ""
					}, sFinalAnswer);
				} else if (!bMock) {
					DirectLlmService.saveDirectChat({
						sessionId: oSendArgs.sessionId,
						modelId: oSendArgs.modelId,
						question: sStoreQ,
						answer: sFinalAnswer,
						elapsedMs: (oRes && oRes.elapsedMs) || 0
					}, sAuth);
				}
				fnFinish();
			}).catch(function (oErr) {
				if (iRaf && typeof window !== "undefined" && window.cancelAnimationFrame) {
					window.cancelAnimationFrame(iRaf);
					iRaf = 0;
				}
				if (that._oDirectAbort === oAbort) { that._oDirectAbort = null; }
				if (oAbort.signal.aborted || (oErr && oErr.name === "AbortError")) {
					if (fnIsCurrent() && sLiveText) {
						var sStoppedHtml = Formatter.sanitizeHtml(Formatter.markdownToHtml(sLiveText));
						oChatModel.setProperty("/messages/" + iIdx + "/raw", sLiveText);
						oChatModel.setProperty("/messages/" + iIdx + "/html", sStoppedHtml);
						var oBody2 = that._findMsgBodyCtrl(iIdx);
						if (oBody2 && oBody2.getDomRef()) { oBody2.getDomRef().innerHTML = sStoppedHtml; }
					}
					return;
				}
				if (!fnIsCurrent()) { return; }
				that._stopThinkingTicker();
				fnSetError((oErr && oErr.message) || String(oErr));
				fnFinish();
			});
		},

		_dlChatHistory: function (sPendingUid) {
			var aMsgs = this.getView().getModel("chat").getProperty("/messages") || [];
			var iEnd = aMsgs.findIndex(function (m) { return m && m.uid === sPendingUid; });
			var aPrev = iEnd < 0 ? aMsgs : aMsgs.slice(0, Math.max(0, iEnd - 1));
			var aOut = [];
			aPrev.forEach(function (m) {
				if (!m || m.streaming || (m.role !== "user" && m.role !== "assistant")) { return; }
				var s = m.role === "user" ? (m.question || m.raw || "") : (m.raw || "");
				if (s) { aOut.push({ role: m.role, content: String(s).slice(0, 4000) }); }
			});
			return aOut.slice(-16);
		},

		_dlStop: function () {
			if (this._oDirectAbort) {
				try { this._oDirectAbort.abort(); } catch (e) { /* ignore */ }
				this._oDirectAbort = null;
			}
		},

		// =================================================================
		// 二、图片粘贴 / 选择 / 预览 / 气泡渲染
		// =================================================================

		_imgInit: function () {
			if (this._bImgPasteBound || typeof document === "undefined") {
				return;
			}
			this._bImgPasteBound = true;
			var that = this;

			// 监听页面内输入卡的粘贴事件（Ctrl+V / Cmd+V 截屏或复制的图片）
			document.addEventListener("paste", function (oEv) {
				var oTarget = oEv.target;
				if (!oTarget || !oTarget.closest || !oTarget.closest(".inputCard")) {
					return;
				}
				var oClip = oEv.clipboardData || window.clipboardData;
				if (!oClip || !oClip.items) { return; }
				var aFiles = [];
				for (var i = 0; i < oClip.items.length; i++) {
					var oItem = oClip.items[i];
					if (oItem && oItem.kind === "file" && /^image\//i.test(oItem.type || "")) {
						var oFile = oItem.getAsFile();
						if (oFile) { aFiles.push(oFile); }
					}
				}
				if (!aFiles.length) { return; }
				// 纯图片粘贴时阻止插入文件名；图文混贴时允许文字继续粘贴
				var sPlain = oClip.getData ? oClip.getData("text/plain") : "";
				if (!sPlain) {
					oEv.preventDefault();
				}
				that._imgAddFiles(aFiles);
			});

			// 拖拽图片到输入卡
			document.addEventListener("dragover", function (oEv) {
				var oCard = oEv.target && oEv.target.closest && oEv.target.closest(".inputCard");
				if (oCard && oEv.dataTransfer && Array.prototype.indexOf.call(oEv.dataTransfer.types || [], "Files") >= 0) {
					oEv.preventDefault();
					oCard.classList.add("imgDragOver");
				}
			});
			document.addEventListener("dragleave", function (oEv) {
				var oCard = oEv.target && oEv.target.closest && oEv.target.closest(".inputCard");
				if (oCard && (!oEv.relatedTarget || !oCard.contains(oEv.relatedTarget))) {
					oCard.classList.remove("imgDragOver");
				}
			});
			document.addEventListener("drop", function (oEv) {
				var oCard = oEv.target && oEv.target.closest && oEv.target.closest(".inputCard");
				if (!oCard) { return; }
				oCard.classList.remove("imgDragOver");
				var aRaw = (oEv.dataTransfer && oEv.dataTransfer.files) ? Array.prototype.slice.call(oEv.dataTransfer.files) : [];
				var aImgs = aRaw.filter(function (f) { return f && /^image\//i.test(f.type || ""); });
				if (!aImgs.length) { return; }
				oEv.preventDefault();
				that._imgAddFiles(aImgs);
			});

			// 预览条的移除 / 清空按钮事件委托
			document.addEventListener("click", function (oEv) {
				var oRm = oEv.target && oEv.target.closest && oEv.target.closest("[data-img-rm]");
				if (oRm) {
					oEv.preventDefault();
					oEv.stopPropagation();
					that._imgRemove(oRm.getAttribute("data-img-rm"));
					return;
				}
				var oClr = oEv.target && oEv.target.closest && oEv.target.closest("[data-img-clear]");
				if (oClr) {
					oEv.preventDefault();
					oEv.stopPropagation();
					that._imgClear();
				}
			});
		},

		onPickImages: function () {
			var that = this;
			if (typeof document === "undefined") { return; }
			if (!this._oImgFileInput) {
				var oInput = document.createElement("input");
				oInput.type = "file";
				oInput.accept = "image/png,image/jpeg,image/webp,image/gif";
				oInput.multiple = true;
				oInput.style.display = "none";
				oInput.addEventListener("change", function () {
					var aFiles = oInput.files ? Array.prototype.slice.call(oInput.files) : [];
					oInput.value = "";
					if (aFiles.length) { that._imgAddFiles(aFiles); }
				});
				document.body.appendChild(oInput);
				this._oImgFileInput = oInput;
			}
			this._oImgFileInput.click();
		},

		_imgAddFiles: function (aFiles) {
			var that = this;
			var oChat = this.getView().getModel("chat");
			var aCur = (oChat.getProperty("/pendingImages") || []).slice();
			var iLeft = DirectLlmService.MAX_IMAGES - aCur.length;
			if (iLeft <= 0) {
				MessageToast.show("单条消息最多附带 " + DirectLlmService.MAX_IMAGES + " 张图片");
				return;
			}
			var aTake = aFiles.slice(0, iLeft);
			if (aFiles.length > iLeft) {
				MessageToast.show("超出上限，已保留前 " + iLeft + " 张图片");
			}
			Promise.all(aTake.map(function (f) {
				return DirectLlmService.compressImageFile(f).catch(function (err) {
					MessageToast.show((err && err.message) || "图片处理失败");
					return null;
				});
			})).then(function (aDone) {
				var aValid = aDone.filter(Boolean);
				if (!aValid.length) { return; }
				var aNext = (oChat.getProperty("/pendingImages") || []).concat(aValid).slice(0, DirectLlmService.MAX_IMAGES);
				oChat.setProperty("/pendingImages", aNext);
				that._imgRenderStrip();
			});
		},

		_imgRemove: function (sId) {
			var oChat = this.getView().getModel("chat");
			var aNext = (oChat.getProperty("/pendingImages") || []).filter(function (x) { return x && x.id !== sId; });
			oChat.setProperty("/pendingImages", aNext);
			this._imgRenderStrip();
		},

		_imgClear: function () {
			var oChat = this.getView().getModel("chat");
			if (!oChat) { return; }
			oChat.setProperty("/pendingImages", []);
			this._imgRenderStrip();
		},

		_imgGetPending: function () {
			var a = this.getView().getModel("chat").getProperty("/pendingImages") || [];
			return a.slice();
		},

		_imgStripHtml: function (aImgs) {
			if (!aImgs || !aImgs.length) {
				return '<div class="imgStrip imgStripHidden"></div>';
			}
			return '<div class="imgStrip"><div class="imgStripList">' +
				aImgs.map(function (img) {
					return '<div class="imgThumb" title="' + esc(img.name || "图片") + '（点击放大）">' +
						'<img class="mdImg imgThumbPic" src="' + esc(img.dataUrl) + '" alt="' + esc(img.name || "图片") + '"/>' +
						'<button type="button" class="imgThumbX" data-img-rm="' + esc(img.id) + '" aria-label="移除图片" title="移除">×</button>' +
						'</div>';
				}).join("") +
				'</div><div class="imgStripFoot"><span>已附带 ' + aImgs.length + ' 张图片 · 可继续粘贴（最多 ' +
				DirectLlmService.MAX_IMAGES + ' 张）</span>' +
				'<button type="button" class="imgStripClear" data-img-clear="1">清空</button></div></div>';
		},

		_imgRenderStrip: function () {
			var oChat = this.getView().getModel("chat");
			var sHtml = this._imgStripHtml(oChat.getProperty("/pendingImages") || []);
			["imgAttachHero", "imgAttachDock"].forEach(function (sId) {
				var oCtrl = this.byId && this.byId(sId);
				if (oCtrl) {
					oCtrl.setContent(sHtml);
				}
			}, this);
		},

		/** 渲染到用户气泡里的缩略图网格（.mdImg 自动复用全屏 lightbox 查看） */
		_imgBubbleHtml: function (aImgs) {
			if (!aImgs || !aImgs.length) { return ""; }
			return '<div class="userImgGrid">' + aImgs.map(function (img) {
				return '<img class="mdImg userAttachImg" src="' + esc(img.dataUrl) + '" alt="' + esc(img.name || "图片") + '"/>';
			}).join("") + "</div>";
		}
	};
});
