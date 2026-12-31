sap.ui.define([], function () {
	"use strict";

	/**
	 * =====================================================================
	 * 前端直连模型（SSE 流式）与多模态图片服务
	 * =====================================================================
	 *  · 配置按账号存在 localStorage（lingxi-direct-llm:<user>），合并 config.js directLlm
	 *  · 自动复用当前选中模型在 SAP ZAI_MODEL_CFG 里的 EndpointUrl / ApiModel / AuthType / ThinkMode
	 *  · 支持 OpenAI 兼容 SSE 流式（含 reasoning_content / <think> / usage）与 Ollama NDJSON 流式
	 *  · 支持粘贴/选择图片前端画布压缩（最大边 1600px），多模态 image_url / Ollama images 发送
	 *  · 提供 /direct/model、/chat/save、/chat/send 轻量对接 SAP ZCL_AI_AGENT_HTTP（不可用时静默降级）
	 * =====================================================================
	 */

	var PREF_PREFIX = "lingxi-direct-llm:";
	var MAX_IMAGE_DIM = 1600;
	var MAX_IMAGE_BYTES = 12 * 1024 * 1024;
	var MAX_IMAGES = 4;

	function cfgDefault() {
		var c = (window.ZAI_CONFIG && window.ZAI_CONFIG.directLlm) || {};
		return {
			enabled: c.enabled === true,
			endpointUrl: String(c.endpointUrl || "").trim(),
			apiKey: String(c.apiKey || ""),
			authType: String(c.authType || "").trim().toUpperCase(),
			apiModel: String(c.apiModel || "").trim()
		};
	}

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

	function sapPost(sPath, oBody, sAuthHeader) {
		var h = {
			"Content-Type": "application/json",
			"X-Lingxi-Agent": "1",
			"X-Requested-With": "XMLHttpRequest"
		};
		if (sAuthHeader && /^Basic\s+\S+$/.test(sAuthHeader)) {
			h.Authorization = sAuthHeader;
		}
		return fetch(agentBase() + sPath + sapQuery(), {
			method: "POST",
			credentials: "same-origin",
			headers: h,
			body: JSON.stringify(oBody || {})
		}).then(function (res) {
			return res.text().then(function (sText) {
				var oData = null;
				try { oData = sText ? JSON.parse(sText) : null; } catch (e) { /* 非 JSON */ }
				if (!res.ok) {
					var sMsg = (oData && (oData.message || (oData.error && oData.error.message))) || ("HTTP " + res.status);
					var err = new Error(sMsg);
					err.status = res.status;
					throw err;
				}
				return oData;
			});
		});
	}

	/** 拆开正文开头的 <think>…</think> */
	function splitThink(sText) {
		var s = String(sText || "");
		var m = /^\s*<think>([\s\S]*?)<\/think>\s*/i.exec(s);
		if (!m) {
			return { reasoning: "", answer: s };
		}
		return { reasoning: m[1].trim(), answer: s.slice(m[0].length) };
	}

	/** 实时分流正文中的 <think>…</think> 标签（兼容标签被拆在两个 chunk 里） */
	function createThinkSplitter(onThink, onText) {
		var bInThink = false;
		var bStartedText = false;
		var bStartedThink = false;
		var sBuf = "";
		return {
			push: function (sDelta) {
				if (!sDelta) { return; }
				var s = sBuf + sDelta;
				sBuf = "";
				while (s) {
					if (bInThink) {
						var iClose = s.toLowerCase().indexOf("</think>");
						if (iClose >= 0) {
							var sPart = s.slice(0, iClose);
							if (sPart) { bStartedThink = true; onThink(sPart); }
							bInThink = false;
							s = s.slice(iClose + 8);
							continue;
						}
						var iKeep = Math.min(7, s.length);
						var sSafe = s.slice(0, s.length - iKeep);
						sBuf = s.slice(s.length - iKeep);
						if (sSafe) { bStartedThink = true; onThink(sSafe); }
						break;
					} else {
						if (!bStartedText && !bStartedThink) {
							var iOpen = s.toLowerCase().indexOf("<think>");
							if (iOpen >= 0 && !/\S/.test(s.slice(0, iOpen))) {
								bInThink = true;
								s = s.slice(iOpen + 7);
								continue;
							}
							if (/^\s*<t?h?i?n?k?$/i.test(s)) {
								sBuf = s;
								break;
							}
						}
						bStartedText = true;
						onText(s);
						break;
					}
				}
			},
			flush: function () {
				if (!sBuf) { return; }
				var sLeft = sBuf;
				sBuf = "";
				if (bInThink) { bStartedThink = true; onThink(sLeft); }
				else { bStartedText = true; onText(sLeft); }
			}
		};
	}

	/** 构造前端多模态消息数组 */
	function buildOpenAiMessages(aHistory, sQuestion, aImages, sSystemPrompt) {
		var aOut = [];
		if (sSystemPrompt) {
			aOut.push({ role: "system", content: sSystemPrompt });
		}
		(aHistory || []).forEach(function (m) {
			if (!m || !m.content || (m.role !== "user" && m.role !== "assistant")) { return; }
			aOut.push({ role: m.role, content: String(m.content) });
		});
		var aImgs = Array.isArray(aImages) ? aImages.filter(function (x) { return x && x.dataUrl; }) : [];
		if (aImgs.length) {
			var aParts = [{ type: "text", text: sQuestion || "请查看并分析这张图片。" }];
			aImgs.forEach(function (img) {
				aParts.push({ type: "image_url", image_url: { url: img.dataUrl } });
			});
			aOut.push({ role: "user", content: aParts });
		} else {
			aOut.push({ role: "user", content: sQuestion });
		}
		return aOut;
	}

	function buildOllamaMessages(aHistory, sQuestion, aImages, sSystemPrompt) {
		var aOut = [];
		if (sSystemPrompt) {
			aOut.push({ role: "system", content: sSystemPrompt });
		}
		(aHistory || []).forEach(function (m) {
			if (!m || !m.content || (m.role !== "user" && m.role !== "assistant")) { return; }
			aOut.push({ role: m.role, content: String(m.content) });
		});
		var aImgs = Array.isArray(aImages) ? aImages.filter(function (x) { return x && x.dataUrl; }).map(function (img) {
			var iIdx = img.dataUrl.indexOf(",");
			return iIdx >= 0 ? img.dataUrl.slice(iIdx + 1) : img.dataUrl;
		}) : [];
		var oUser = { role: "user", content: sQuestion || "请查看并分析这张图片。" };
		if (aImgs.length) {
			oUser.images = aImgs;
		}
		aOut.push(oUser);
		return aOut;
	}

	var Service = {
		MAX_IMAGES: MAX_IMAGES,

		getPrefs: function (sUser) {
			var oDef = cfgDefault();
			try {
				var sRaw = window.localStorage.getItem(PREF_PREFIX + (sUser || ""));
				if (!sRaw) { return oDef; }
				var o = JSON.parse(sRaw);
				if (!o || typeof o !== "object") { return oDef; }
				return {
					enabled: typeof o.enabled === "boolean" ? o.enabled : oDef.enabled,
					endpointUrl: o.endpointUrl !== undefined ? String(o.endpointUrl || "").trim() : oDef.endpointUrl,
					apiKey: o.apiKey !== undefined ? String(o.apiKey || "") : oDef.apiKey,
					authType: o.authType !== undefined ? String(o.authType || "").trim().toUpperCase() : oDef.authType,
					apiModel: o.apiModel !== undefined ? String(o.apiModel || "").trim() : oDef.apiModel
				};
			} catch (e) {
				return oDef;
			}
		},

		savePrefs: function (sUser, oPrefs) {
			var oSave = {
				enabled: !!(oPrefs && oPrefs.enabled),
				endpointUrl: String((oPrefs && oPrefs.endpointUrl) || "").trim(),
				apiKey: String((oPrefs && oPrefs.apiKey) || ""),
				authType: String((oPrefs && oPrefs.authType) || "").trim().toUpperCase(),
				apiModel: String((oPrefs && oPrefs.apiModel) || "").trim()
			};
			try {
				window.localStorage.setItem(PREF_PREFIX + (sUser || ""), JSON.stringify(oSave));
			} catch (e) { /* 无本地存储 */ }
			return oSave;
		},

		/**
		 * 合并前端偏好 + config.js + SAP 模型配置，返回最终用于直连流式的完整配置。
		 */
		resolveConfig: function (oOpt) {
			var o = oOpt || {};
			var oPref = o.prefs || this.getPrefs(o.user);
			var oCfg = cfgDefault();
			var oSrv = o.serverDirect || {};
			var oMeta = o.modelMeta || {};
			var sThinkMode = String(o.thinkMode || oSrv.thinkMode || "").toUpperCase();
			if (sThinkMode && /^(DS|QW|OL)[01]$/.test(sThinkMode) && typeof o.thinkOn === "boolean") {
				sThinkMode = sThinkMode.slice(0, 2) + (o.thinkOn ? "1" : "0");
			}
			var sEndpoint = String(oPref.endpointUrl || oCfg.endpointUrl || oSrv.endpointUrl || oMeta.EndpointUrl || "").trim();
			var sApproved = String(oSrv.endpointUrl || oMeta.EndpointUrl || "").trim();
			var bCustom = !!sEndpoint && sEndpoint !== sApproved;
			var nTemp = Number(oSrv.temperature != null ? oSrv.temperature : oMeta.Temperature);
			var nMax = parseInt(oSrv.maxTokens || oMeta.MaxTokens || "4096", 10);
			return {
				enabled: !!oPref.enabled,
				endpointUrl: sEndpoint,
				isCustomEndpoint: bCustom,
				apiModel: String(oPref.apiModel || oCfg.apiModel || oSrv.apiModel || oMeta.ApiModel || oMeta.ModelId || "").trim(),
				modelType: String(oSrv.modelType || oMeta.ModelType || "OPENAI").toUpperCase(),
				authType: String(oPref.authType || oCfg.authType || oSrv.authType || oMeta.AuthType || "NONE").toUpperCase(),
				apiKey: String(oPref.apiKey || (sEndpoint === oCfg.endpointUrl && oCfg.apiKey) || (!bCustom && oSrv.apiKey) || ""),
				temperature: Number.isFinite(nTemp) && nTemp >= 0 ? nTemp : 0.3,
				maxTokens: Number.isFinite(nMax) && nMax > 0 ? nMax : 4096,
				thinkMode: sThinkMode
			};
		},

		fetchServerDirectCfg: function (sModelId, sThink, sAuthHeader) {
			return sapPost("/direct/model", { modelId: sModelId || "", think: sThink || "" }, sAuthHeader)
				.then(function (r) { return (r && r.directLlm) || null; })
				.catch(function () { return null; });
		},

		saveDirectChat: function (oPayload, sAuthHeader) {
			return sapPost("/chat/save", {
				sessionId: oPayload.sessionId || "",
				modelId: oPayload.modelId || "",
				question: oPayload.question || "",
				answer: oPayload.answer || "",
				elapsedMs: parseInt(oPayload.elapsedMs || 0, 10) || 0
			}, sAuthHeader).catch(function () { return null; });
		},

		/** 对话模式未开前端直连、但用户粘贴了图片时：经 SAP /chat/send 转发并落库 */
		sendSapMultimodalChat: function (oOpts) {
			var aMsgs = buildOpenAiMessages(oOpts.history, oOpts.question, oOpts.images, oOpts.systemPrompt);
			return sapPost("/chat/send", {
				sessionId: oOpts.sessionId || "",
				modelId: oOpts.modelId || "",
				question: oOpts.storageQuestion || oOpts.question || "",
				think: oOpts.think || "",
				messages: aMsgs
			}, oOpts.authHeader);
		},

		/**
		 * 前端直连流式对话（OpenAI SSE / Ollama NDJSON；演示模式走本地分段流式模拟）
		 * @param {object} o
		 * @param {object} o.config resolveConfig 的结果
		 * @param {Array} o.history 历史消息 [{role, content}]
		 * @param {string} o.question 本轮文本
		 * @param {Array} [o.images] [{dataUrl, name, mime}]
		 * @param {string} [o.systemPrompt]
		 * @param {boolean} [o.mock]
		 * @param {AbortSignal} [o.signal]
		 * @param {function(string)} [o.onThinkDelta]
		 * @param {function(string)} [o.onTextDelta]
		 * @returns {Promise<{answer, reasoning, elapsedMs, streamed:true}>}
		 */
		streamChat: function (o) {
			var t0 = Date.now();
			if (o.mock) {
				return this._mockStreamChat(o, t0);
			}
			var oCfg = o.config || {};
			if (!oCfg.endpointUrl) {
				return Promise.reject(new Error("未配置模型服务地址（EndpointUrl），请在「设置 → 连接」填写直连地址或检查模型管理配置。"));
			}
			var bOllama = oCfg.modelType === "OLLAMA";
			var sUrl = oCfg.endpointUrl;
			var oHeaders = { "Content-Type": "application/json" };
			if (oCfg.apiKey) {
				if (oCfg.authType === "X_API_KEY") {
					oHeaders["x-api-key"] = oCfg.apiKey;
				} else if (oCfg.authType !== "NONE") {
					oHeaders.Authorization = "Bearer " + oCfg.apiKey;
				}
			}

			var fnBuildBody = function (bWithExtras) {
				if (bOllama) {
					var oOl = {
						model: oCfg.apiModel,
						messages: buildOllamaMessages(o.history, o.question, o.images, o.systemPrompt),
						stream: true,
						options: { temperature: oCfg.temperature, num_predict: oCfg.maxTokens > 0 ? oCfg.maxTokens : -1 }
					};
					if (bWithExtras && /^OL[01]$/.test(oCfg.thinkMode || "")) {
						oOl.think = oCfg.thinkMode.endsWith("1");
					}
					return JSON.stringify(oOl);
				}
				var oOai = {
					model: oCfg.apiModel,
					messages: buildOpenAiMessages(o.history, o.question, o.images, o.systemPrompt),
					stream: true,
					temperature: oCfg.temperature,
					max_tokens: oCfg.maxTokens > 0 ? oCfg.maxTokens : 4096
				};
				if (bWithExtras) {
					oOai.stream_options = { include_usage: true };
					if (/^(DS|QW)[01]$/.test(oCfg.thinkMode || "")) {
						var bOn = oCfg.thinkMode.endsWith("1");
						oOai.chat_template_kwargs = oCfg.thinkMode.indexOf("DS") === 0
							? { thinking: bOn } : { enable_thinking: bOn };
					}
				}
				return JSON.stringify(oOai);
			};

			var fnFetch = function (bWithExtras) {
				return fetch(sUrl, {
					method: "POST",
					headers: oHeaders,
					body: fnBuildBody(bWithExtras),
					signal: o.signal
				}).catch(function (err) {
					if (o.signal && o.signal.aborted) { throw err; }
					throw new Error("前端直连模型失败（可能是跨域 CORS 未放行、地址不可达或 HTTPS 页面请求了 HTTP 地址：" +
						sUrl + "；" + ((err && err.message) || String(err)) + "）。可在输入框或设置中关闭「直连流式」切回 SAP 转发。");
				});
			};

			return fnFetch(true).then(function (res) {
				if ((res.status === 400 || res.status === 422)) {
					return fnFetch(false);
				}
				return res;
			}).then(function (res) {
				if (!res.ok) {
					return res.text().then(function (sErrText) {
						var sMsg = "HTTP " + res.status;
						try {
							var oE = JSON.parse(sErrText);
							if (oE && oE.error && oE.error.message) { sMsg += " - " + oE.error.message; }
							else if (oE && oE.message) { sMsg += " - " + oE.message; }
						} catch (e) {
							if (sErrText) { sMsg += " - " + sErrText.slice(0, 220); }
						}
						throw new Error(sMsg);
					});
				}
				var sType = (res.headers && res.headers.get("content-type")) || "";
				// 某些网关即使传 stream:true 也回完整 JSON
				if (!bOllama && !/text\/event-stream/i.test(sType) && /application\/json/i.test(sType)) {
					return res.json().then(function (oJson) {
						var oMsg = (oJson && oJson.choices && oJson.choices[0] && oJson.choices[0].message) || {};
						var oSplit = splitThink(oMsg.content || "");
						var sRsn = [oMsg.reasoning_content || oMsg.reasoning || "", oSplit.reasoning].filter(Boolean).join("\n\n");
						if (sRsn && o.onThinkDelta) { o.onThinkDelta(sRsn); }
						if (oSplit.answer && o.onTextDelta) { o.onTextDelta(oSplit.answer); }
						return { answer: oSplit.answer, reasoning: sRsn, elapsedMs: Date.now() - t0, streamed: true };
					});
				}
				return Service._consumeStream(res, bOllama, o, t0);
			});
		},

		_consumeStream: function (res, bOllama, o, t0) {
			var sAnswer = "";
			var sReasoning = "";
			var oSplit = createThinkSplitter(
				function (sT) { sReasoning += sT; if (o.onThinkDelta) { o.onThinkDelta(sT); } },
				function (sC) { sAnswer += sC; if (o.onTextDelta) { o.onTextDelta(sC); } }
			);
			var oReader = res.body && res.body.getReader ? res.body.getReader() : null;
			if (!oReader) {
				return res.text().then(function (sAll) {
					oSplit.push(sAll);
					oSplit.flush();
					return { answer: sAnswer, reasoning: sReasoning, elapsedMs: Date.now() - t0, streamed: true };
				});
			}
			var oDecoder = new TextDecoder("utf-8");
			var sCarry = "";
			var fnHandleLine = function (sLine) {
				var sTrim = sLine.trim();
				if (!sTrim) { return; }
				if (bOllama) {
					try {
						var oOl = JSON.parse(sTrim);
						if (oOl.message) {
							if (oOl.message.thinking) { sReasoning += oOl.message.thinking; if (o.onThinkDelta) { o.onThinkDelta(oOl.message.thinking); } }
							if (oOl.message.content) { oSplit.push(oOl.message.content); }
						}
					} catch (e) { /* 忽略半行 */ }
					return;
				}
				if (sTrim.indexOf("data:") !== 0) { return; }
				var sPayload = sTrim.slice(5).trim();
				if (!sPayload || sPayload === "[DONE]") { return; }
				try {
					var oChunk = JSON.parse(sPayload);
					var oChoice = oChunk && oChunk.choices && oChunk.choices[0];
					var oDelta = oChoice && (oChoice.delta || oChoice.message);
					if (oDelta) {
						var sRc = oDelta.reasoning_content || oDelta.reasoning || "";
						if (sRc) { sReasoning += sRc; if (o.onThinkDelta) { o.onThinkDelta(sRc); } }
						if (typeof oDelta.content === "string" && oDelta.content) { oSplit.push(oDelta.content); }
					}
				} catch (e) { /* 忽略非 JSON 心跳行 */ }
			};

			var fnPump = function () {
				return oReader.read().then(function (oStep) {
					if (oStep.done) {
						if (sCarry) { fnHandleLine(sCarry); }
						oSplit.flush();
						return { answer: sAnswer, reasoning: sReasoning, elapsedMs: Date.now() - t0, streamed: true };
					}
					sCarry += oDecoder.decode(oStep.value, { stream: true });
					var aLines = sCarry.split(/\r?\n/);
					sCarry = aLines.pop() || "";
					aLines.forEach(fnHandleLine);
					return fnPump();
				});
			};
			return fnPump();
		},

		_mockStreamChat: function (o, t0) {
			var aImgs = Array.isArray(o.images) ? o.images : [];
			var sThink = o.thinkOn
				? "正在通过前端直连流式通道解析问题" + (aImgs.length ? "及附带的 " + aImgs.length + " 张图片" : "") + "，准备逐段输出回答。"
				: "";
			var sFull = (aImgs.length
				? "已收到你粘贴的 **" + aImgs.length + " 张图片**（前端直连流式演示）。\n\n"
				: "已通过 **前端直连流式** 通道响应你的问题（演示模式）。\n\n") +
				"你问的是：「" + (o.question || "查看图片") + "」\n\n" +
				"- 接入公司真实模型地址后，浏览器会直接向模型发起 `stream: true` 请求，实时逐字输出思考与正文。\n" +
				"- 图片会以标准 OpenAI `image_url`（Base64 Data URL）发送给视觉模型。";

			var aThinkChunks = sThink ? sThink.match(/.{1,6}/g) || [] : [];
			var aTextChunks = sFull.match(/[\s\S]{1,8}/g) || [];
			var sAccThink = "", sAccText = "";

			return new Promise(function (resolve, reject) {
				var iT = 0, iA = 0;
				var fnStep = function () {
					if (o.signal && o.signal.aborted) {
						var err = new Error("AbortError");
						err.name = "AbortError";
						err.partialAnswer = sAccText;
						err.partialReasoning = sAccThink;
						reject(err);
						return;
					}
					if (iT < aThinkChunks.length) {
						var sC1 = aThinkChunks[iT++];
						sAccThink += sC1;
						if (o.onThinkDelta) { o.onThinkDelta(sC1); }
						setTimeout(fnStep, 28);
						return;
					}
					if (iA < aTextChunks.length) {
						var sC2 = aTextChunks[iA++];
						sAccText += sC2;
						if (o.onTextDelta) { o.onTextDelta(sC2); }
						setTimeout(fnStep, 24);
						return;
					}
					resolve({ answer: sAccText, reasoning: sAccThink, elapsedMs: Date.now() - t0, streamed: true });
				};
				setTimeout(fnStep, 60);
			});
		},

		/**
		 * 图片压缩与转 Data URL（粘贴截屏 / 选择图片共用）
		 * 最大边 1600px，较大图转 JPEG 0.84 保证清晰度与请求体积平衡
		 */
		compressImageFile: function (oFile) {
			return new Promise(function (resolve, reject) {
				if (!oFile || !/^image\//i.test(oFile.type || "")) {
					reject(new Error("仅支持图片文件（PNG / JPG / WebP / GIF）"));
					return;
				}
				if (oFile.size > MAX_IMAGE_BYTES) {
					reject(new Error("单张图片不能超过 12 MB"));
					return;
				}
				var oReader = new FileReader();
				oReader.onerror = function () { reject(new Error("读取图片失败")); };
				oReader.onload = function () {
					var sRawUrl = String(oReader.result || "");
					// Node/无 Canvas 环境下直接回退原 Data URL
					if (typeof document === "undefined" || typeof Image === "undefined") {
						resolve({
							id: "img_" + Date.now() + "_" + Math.random().toString(16).slice(2, 7),
							name: oFile.name || "粘贴图片.png",
							mime: oFile.type || "image/png",
							dataUrl: sRawUrl,
							sizeKb: Math.max(1, Math.round((oFile.size || sRawUrl.length * 0.75) / 1024))
						});
						return;
					}
					var oImg = new Image();
					oImg.onerror = function () { reject(new Error("图片解码失败")); };
					oImg.onload = function () {
						try {
							var w = oImg.naturalWidth || oImg.width || 1;
							var h = oImg.naturalHeight || oImg.height || 1;
							var nScale = Math.min(1, MAX_IMAGE_DIM / Math.max(w, h));
							var nw = Math.max(1, Math.round(w * nScale));
							var nh = Math.max(1, Math.round(h * nScale));
							var sFinalUrl = sRawUrl;
							var sMime = oFile.type || "image/png";
							// 小图且尺寸未超标时保留原图，大图统一缩放压缩
							if (nScale < 1 || sRawUrl.length > 450000) {
								var oCanvas = document.createElement("canvas");
								oCanvas.width = nw;
								oCanvas.height = nh;
								var oCtx = oCanvas.getContext("2d");
								if (oCtx) {
									oCtx.fillStyle = "#ffffff";
									oCtx.fillRect(0, 0, nw, nh);
									oCtx.drawImage(oImg, 0, 0, nw, nh);
									sMime = "image/jpeg";
									sFinalUrl = oCanvas.toDataURL("image/jpeg", 0.84);
								}
							}
							resolve({
								id: "img_" + Date.now() + "_" + Math.random().toString(16).slice(2, 7),
								name: oFile.name || ("截图_" + new Date().toTimeString().slice(0, 8).replace(/:/g, "") + ".png"),
								mime: sMime,
								dataUrl: sFinalUrl,
								width: nw,
								height: nh,
								sizeKb: Math.max(1, Math.round(sFinalUrl.length * 0.75 / 1024))
							});
						} catch (e) {
							resolve({
								id: "img_" + Date.now() + "_" + Math.random().toString(16).slice(2, 7),
								name: oFile.name || "粘贴图片.png",
								mime: oFile.type || "image/png",
								dataUrl: sRawUrl,
								sizeKb: Math.max(1, Math.round(sRawUrl.length * 0.75 / 1024))
							});
						}
					};
					oImg.src = sRawUrl;
				};
				oReader.readAsDataURL(oFile);
			});
		}
	};

	return Service;
});
