sap.ui.define([
        "zai/chat/service/ChatService"
], function (ChatService) {
        "use strict";

        // 仅保存本次页面生命周期内的消息数据，不缓存 UI5 控件或写入浏览器存储。
        return {
                _clearSessionMessages: function () {
                        this.getView().getModel("chat").setProperty("/input", "");
                        this._skillSelections = {};
                        this._skillActiveKey = "";
                        this._skillLoadToken = (this._skillLoadToken || 0) + 1;
                        Object.keys(this._mRuns || {}).forEach(function (k) {
                                this._stopRun("stopped", this._mRuns[k]);
                        }, this);
                        this._releaseBusy();
                        this._mRuns = Object.create(null);
                        this._mSessionMessages = Object.create(null);
                        this._mFocusArt = {};
                        this._sMessagesSession = null;
                        var oCtx = this.getView().getModel("chat").getProperty("/currentSession") || {};
                        this._activateSessionMessages(oCtx.id || "", oCtx.mode || "CHAT");
                },

                _sessionMessageState: function (sSid) {
                        var oState = this._mSessionMessages && this._mSessionMessages[sSid];
                        if (oState && this._sMessagesSession === sSid) {
                                var oChat = this.getView().getModel("chat");
                                oState.messages = oChat.getProperty("/messages") || [];
                                oState.draft = oChat.getProperty("/input") || "";
                                oState.currentTask = oChat.getProperty("/currentTask");
                                oState.taskBadge = oChat.getProperty("/taskBadge") || "";
                                oState.taskBadgeState = oChat.getProperty("/taskBadgeState") || "None";
                                oState.taskBadgeTip = oChat.getProperty("/taskBadgeTip") || "";
                        }
                        return oState;
                },

                _activateSessionMessages: function (sSid, sMode, sDraft) {
                        var oChat = this.getView().getModel("chat");
                        if (this._sMessagesSession === sSid) {
                                if (sDraft !== undefined) {
                                        var oCur = this._sessionMessageState(sSid);
                                        if (oCur) { oCur.draft = sDraft; }
                                        oChat.setProperty("/input", sDraft || "");
                                }
                                return;
                        }
                        var oPrev = this._sessionMessageState(this._sMessagesSession);
                        if (oPrev) {
                                // 被中断的普通回复仍需回读后端，不能永久停留在占位/半截打字状态。
                                oPrev.refresh = oPrev.messages.some(function (m) { return m.streaming || m.waiting || m.requestPending; });
                                oPrev.loaded = oPrev.loaded || oPrev.messages.length > 0;
                        }
                        this._releaseBusy();
                        this._mSessionMessages = this._mSessionMessages || Object.create(null);
                        var oState = this._mSessionMessages[sSid];
                        if (!oState) {
                                oState = this._mSessionMessages[sSid] = {
                                        messages: [], draft: "", loaded: false, version: 0, mode: sMode,
                                        currentTask: null, taskBadge: ""
                                };
                        }
                        this._sMessagesSession = sSid;
                        // 宿主控件随列表销毁重建；缓存只保留消息条目和稳定 uid。
                        this._mAskHosts = {};
                        if (sDraft !== undefined) { oState.draft = sDraft; }
                        oChat.setProperty("/input", oState.draft || "");
                        oChat.setProperty("/messages", oState.messages);
                        oChat.setProperty("/currentTask", oState.currentTask);
                        oChat.setProperty("/taskBadge", oState.taskBadge);
                        oChat.setProperty("/taskBadgeState", oState.taskBadgeState || "None");
                        oChat.setProperty("/taskBadgeTip", oState.taskBadgeTip || "");
                        if (this._rtContextInfo) { this._rtContextInfo(); }
                },

                /** 回读被中断的回复时复用已有条目，并把本地报表结果留在原来的位置。 */
                _mergeSessionHistory: function (aHistory, aCached) {
                        var that = this;
                        var aOut = [], iNext = 0, aLive = [];
                        aCached.forEach(function (oEntry) {
                                if (oEntry.localResult) {
                                        aOut.push(oEntry);
                                        return;
                                }
                                // 20261109（11.9 #01/#03）：浏览器引擎这一轮还在跑 —— SAP 要等跑完才存问答，
                                // 历史里还没有它；保留本地的提问和过程条目，放在最后，跑完后再回读补齐
                                if (that._isLiveRunEntry(oEntry)) {
                                        aLive.push(oEntry);
                                        return;
                                }
                                if (oEntry.waiting || oEntry.requestPending || oEntry.streaming) { return; }
                                var iMatch = -1;
                                for (var i = iNext; i < aHistory.length; i++) {
                                        if (aHistory[i].role === oEntry.role && aHistory[i].raw === oEntry.raw) {
                                                iMatch = i;
                                                break;
                                        }
                                }
                                if (iMatch >= 0) {
                                        oEntry.msgSeq = aHistory[iMatch].msgSeq;
                                        aOut = aOut.concat(aHistory.slice(iNext, iMatch), [oEntry]);
                                        iNext = iMatch + 1;
                                }
                        });
                        return aOut.concat(aHistory.slice(iNext), aLive);
                },

                /** 条目属于浏览器引擎正在跑的一轮（占位回复本身，或它对应的那条提问） */
                _isLiveRunEntry: function (oEntry) {
                        var sUid = oEntry && (oEntry.runUid || (oEntry.tl ? oEntry.uid : ""));
                        var s = sUid && this._mRt && this._mRt[sUid];
                        return !!(s && s.status === "RUNNING");
                },

                /**
                 * 20261109：当前会话有浏览器引擎还在跑的一轮（切走再切回）→ 恢复忙碌态：发送键变停止，
                 * 不能在同一任务里再并发一轮；底栏显示这一轮的计数。没有在跑的 → 解除这种恢复出来的忙碌态，
                 * 底栏换成这个会话最近一轮的数字（不再显示别的会话的）。
                 * 本页正常发送中的忙碌态（有发送令牌）不动。
                 */
                _syncLiveRunBusy: function () {
                        if (!this._rtActiveUid) { return; }
                        var oChat = this.getView().getModel("chat");
                        var sUid = this._rtActiveUid();
                        var oRun = sUid ? this._mRt[sUid] : null;
                        if (oRun) {
                                this._rtInfo(oRun);
                                if (!oChat.getProperty("/busy")) {
                                        oChat.setProperty("/busy", true);
                                        this._setSendBtnBusy(true);
                                        this._syncActivity();
                                }
                                return;
                        }
                        if (this._sStreamToken) { return; }
                        // 底栏显示这个会话最近一轮的计数（本页没跑过就清空）
                        var sCur = this._sMessagesSession, oLast = null;
                        Object.keys(this._mRt || {}).forEach(function (k) {
                                // 只认本页真跑过的（有 t0）；刷新后从精简记录画回来的时间线没有计数
                                if (this._mRt[k].sid === sCur && this._mRt[k].t0) { oLast = this._mRt[k]; }
                        }, this);
                        this._rtInfo(oLast);
                        if (oChat.getProperty("/busy")) {
                                oChat.setProperty("/busy", false);
                                this._setSendBtnBusy(false);
                                this._syncActivity();
                        }
                },

                /**
                 * 20261109（11.9 #01/#03）：浏览器引擎的一轮在用户切走后才结束 —— 回复没能写到界面上
                 * （SAP 已在 run/finish 存好问答）。标记这个会话要回读；正开着它就立刻回读，
                 * 否则下次切回来时回读。不回读的话这一轮会从界面和下一轮的对话历史里一起丢掉。
                 */
                _reloadAfterDetachedRun: function (sSid) {
                        var oState = this._mSessionMessages && this._mSessionMessages[sSid];
                        if (!oState) { return; }
                        oState.refresh = true;
                        if (this._sMessagesSession === sSid) {
                                this._syncLiveRunBusy();   // 这一轮已结束：解除切回时恢复的「运行中」
                                this._readSessionHistory(sSid, true).catch(function (sErr) {
                                        console.warn("[ChatService] 历史加载失败: " + sErr);
                                });
                        }
                },

                _readSessionHistory: function (sSid, bAgent) {
                        var that = this;
                        var oState = this._sessionMessageState(sSid);
                        if (!oState) { return Promise.resolve(); }
                        var fnShow = function () {
                                if (that._sMessagesSession !== sSid) { return; }
                                that.getView().getModel("chat").setProperty("/messages", oState.messages);
                                that._syncLiveRunBusy();
                                that._setViewLayout(bAgent || oState.messages.length > 0);
                                that._scrollToBottom();
                                setTimeout(function () { that._highlightCodeBlocks(); }, 150);
                        };
                        fnShow();
                        if (oState.loaded && !oState.refresh) { return Promise.resolve(); }
                        var iVersion = oState.version;
                        var oRead = oState.read = {};
                        return ChatService.getHistory(sSid).then(function (aRows) {
                                // 删除会话、再次加载或加载期间发送了新消息，旧响应都不能覆盖它。
                                if (!that._mSessionMessages || that._mSessionMessages[sSid] !== oState ||
                                        oState.read !== oRead || oState.version !== iVersion) { return; }
                                var aHistory = aRows.map(function (oRow) {
                                        var oEntry = that._buildEntry(oRow.Role, oRow.Content, oRow.CreatedAt, oRow.SkillMeta || "");
                                        oEntry.ts = String(oRow.CreatedAt || "");   // DATA-01：恢复的结果卡按这个时间插回原位
                                        oEntry.msgSeq = parseInt(oRow.MsgSeq, 10) || 0;   // 20261108：新引擎过程记录按它对回这条回复
                                        if (bAgent && oRow.Role === "assistant") {
                                                oEntry.sender = that._rb().getText("agentSender");
                                        }
                                        return oEntry;
                                });
                                // 后台结果可能在读历史期间刚写入，合并时取最新缓存。
                                that._sessionMessageState(sSid);
                                oState.messages = that._mergeSessionHistory(aHistory, oState.messages);
                                oState.loaded = true;
                                oState.refresh = false;
                                fnShow();
                                // 20261108（界面改版）：新引擎各轮的过程时间线（拿不到不影响历史）
                                if (bAgent && that._rtRestore) {
                                        that._rtRestore(sSid, oState, function () {
                                                return ChatService._basicHeader ? ChatService._basicHeader() : "";
                                        });
                                }
                                // 20261025（DATA-01）：首次打开（含刷新页面后）补回结果表、图表、续跟运行与参数卡
                                return that._rrRestore(sSid, oState, bAgent);
                        });
                },

                _appendSessionEntry: function (sSid, oEntry) {
                        var oState = this._sessionMessageState(sSid);
                        if (!oState) { return false; }   // 会话已删除，不让迟到结果复活它
                        oState.messages.push(oEntry);
                        if (this._sMessagesSession === sSid) {
                                this.getView().getModel("chat").setProperty("/messages", oState.messages.slice());
                                this._setViewLayout(true);
                                this._scrollToBottom();
                        }
                        return true;
                }
        };
});
