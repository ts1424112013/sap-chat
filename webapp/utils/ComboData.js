sap.ui.define(["zai/chat/utils/ChartRenderer"], function (ChartRenderer) {
        "use strict";

        /**
         * 20261031：组合分析（一期，纯前端）—— 把几份报表结果组合成一张表。
         * 数据集格式与结果卡相同：{name, columns:[{name,label,numeric}], rows:[[...]], total, truncated}
         *  · append  追加：结构相近的表上下拼，最前面加一列「来源」；列按列名（标签）对齐
         *  · join    关联：以第一份为主表，其他表按关联列对上（左连接；可选只保留都对上的行）。
         *            其他表同一关联值有多行时先汇总（数值列求和、文字列取第一个），避免主表行被放大
         *  · side    并排：不合并，各表原样放在一起（没有共同列时只能这样）
         * 不访问网络、不碰 DOM，便于 node 测试。
         */

        var SRC_LABEL = "来源";

        function lab(c, i) {
                return String((c && (c.label || c.name)) || ("列" + (i + 1))).trim();
        }

        function normLabel(s) {
                return String(s || "").replace(/\s+/g, "").toUpperCase();
        }

        /**
         * 关联值归一：去空格；纯数字去前导零（订单号 004541152 与 4541152 视为同一个）；
         * 日期统一成 YYYYMMDD（2026-10-31 / 2026.10.31 / 2026/10/31 / 20261031 是同一天）；其余转大写。
         * 20261031（二期）：与 ZCL_AI_COMBO_SERVICE=>norm_key 同口径
         */
        function normKey(v) {
                var s = String(v === null || v === undefined ? "" : v).trim().replace(/ +/g, " ");
                var m = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(s);
                if (m) {
                        return m[1] + ("0" + m[2]).slice(-2) + ("0" + m[3]).slice(-2);
                }
                return /^\d+$/.test(s) ? (s.replace(/^0+(?=\d)/, "")) : s.toUpperCase();
        }

        function numericCols(oDs) {
                var a = ChartRenderer.analyze(oDs).numeric;
                var m = {};
                a.forEach(function (i) { m[i] = true; });
                return m;
        }

        function unitColumn(c) {
                return /^(WAERS|MEINS|VRKME|MSEHI|ERFME|BPRME|GEWEI|VOLEH|CURRENCY|UNIT)$/i.test(c.name) ||
                        /^(币种|幣別|币别|货币|貨幣|单位|單位|计量单位|計量單位)$/.test(String(c.label || "").trim());
        }

        function isNonMeasure(c) {
                if (!c) { return false; }
                if (unitColumn(c)) { return true; }
                if (/^(WERKS|MATNR|LGORT|AUFNR|EBELN|EBELP|VBELN|POSNR|KUNNR|LIFNR|BUKRS|CHARG|KOSTL|PRCTR|EKORG|EKGRP|VKORG|VTWEG|SPART|GJAHR|MONAT|MBLNR|MJAHR|BELNR|PERNR|PLNUM|RSNUM|BANFN|BNFPO|KOKRS|BWTAR|SOBKZ|DISPO|ARBPL|MATKL)$/i.test(c.name || "")) {
                        return true;
                }
                return /(号|號|码|碼|编号|編號|代码|代碼|行号|行號|项次|項次|序号|序號|年份|期间|期間)$/.test(String(c.label || "").trim());
        }

        // 老报表经常只给字段名和纯数字样例。工厂、料号、单据号、成本中心和期间仍是标识。
        function measures(oDs) {
                var m = numericCols(oDs);
                (oDs.columns || []).forEach(function (c, i) {
                        if (isNonMeasure(c)) {
                                delete m[i];
                        }
                });
                return m;
        }

        function anyTruncated(aDs) {
                return aDs.some(function (d) { return !!d.truncated; });
        }

        /** 两表的候选关联列：标签相同、且两边都不是数值列 */
        function suggestKeys(oBase, oOther) {
                var mNumA = measures(oBase), mNumB = measures(oOther);
                var aOut = [];
                // 技术字段名优先；同名标题有多个候选时留给用户选择，不能把同一列配两次。
                var mUsedA = {}, mUsedB = {};
                [true, false].forEach(function (byName) {
                        (oBase.columns || []).forEach(function (ca, ia) {
                                if (mNumA[ia] || mUsedA[ia]) { return; }
                                var key = normLabel(byName ? ca.name : lab(ca, ia));
                                var matches = [];
                                (oOther.columns || []).forEach(function (cb, ib) {
                                        if (key && !mNumB[ib] && !mUsedB[ib] && normLabel(byName ? cb.name : lab(cb, ib)) === key) {
                                                matches.push(ib);
                                        }
                                });
                                if (matches.length !== 1) { return; }
                                mUsedA[ia] = mUsedB[matches[0]] = true;
                                aOut.push({ a: ia, b: matches[0] });
                        });
                });
                return aOut.sort(function (a, b) { return a.a - b.a; });
        }

        function sameShape(aDs) {
                var sig = function (d) {
                        return JSON.stringify((d.columns || []).map(function (c, i) { return normLabel(lab(c, i)); }).sort());
                };
                return aDs.length > 1 && aDs.every(function (d) { return sig(d) === sig(aDs[0]); });
        }

        /** 默认组合方式：结构相同 → 追加；第一份和其他每份都有共同维度列 → 关联；否则并排 */
        function suggestMode(aDs) {
                if (aDs.length < 2) { return "side"; }
                if (sameShape(aDs)) { return "append"; }
                var bJoin = aDs.slice(1).every(function (d) { return suggestKeys(aDs[0], d).length > 0; });
                return bJoin ? "join" : "side";
        }

        // 结果落库按技术名生成行对象。保留不同标题的同名字段，避免后一个覆盖前一个。
        function uniqueName(aCols, sName) {
                var s = sName, i = 1;
                while (aCols.some(function (c) { return normLabel(c.name) === normLabel(s); })) {
                        s = sName + "_" + (++i);
                }
                return s;
        }

        function append(aDs, aNames) {
                var aCols = [{ name: "_SRC", label: SRC_LABEL, numeric: false }];
                var mIdx = Object.create(null), repeated = Object.create(null);
                aDs.forEach(function (d) {
                        var seen = Object.create(null);
                        (d.columns || []).forEach(function (c, i) {
                                var k = normLabel(lab(c, i));
                                if (seen[k]) { repeated[k] = true; }
                                seen[k] = true;
                        });
                });
                var aRows = [];
                aDs.forEach(function (d, source) {
                        var mNum = measures(d);
                        var aMap = (d.columns || []).map(function (c, i) {
                                var label = lab(c, i), key = normLabel(label);
                                var name = c.name || ("C" + (i + 1));
                                var k = JSON.stringify([key, repeated[key] ? normLabel(name) : ""]);
                                if (mIdx[k] === undefined) {
                                        mIdx[k] = aCols.length;
                                        aCols.push({ name: uniqueName(aCols, name), label: repeated[key] ? label + "·" + name : label, numeric: !!mNum[i] });
                                } else if (!mNum[i]) {
                                        aCols[mIdx[k]].numeric = false;
                                }
                                return mIdx[k];
                        });
                        (d.rows || []).forEach(function (r) {
                                var aRow = aCols.map(function () { return ""; });
                                aRow[0] = aNames[source] || d.name || "";
                                aMap.forEach(function (iTo, iFrom) { aRow[iTo] = r[iFrom] === null || r[iFrom] === undefined ? "" : r[iFrom]; });
                                aRows.push(aRow);
                        });
                });
                aRows.forEach(function (r) { while (r.length < aCols.length) { r.push(""); } });
                return {
                        name: aNames.join(" + "), status: "OK", columns: aCols, rows: aRows,
                        total: aRows.length, truncated: anyTruncated(aDs),
                        note: aDs.length + " 份结果上下拼成 " + aRows.length + " 行，列按列名对齐"
                };
        }

        /**
         * @param {object[]} aDs 数据集（第一份为主表）
         * @param {string[]} aNames 各份名称
         * @param {object[][]} aKeys aKeys[k] = 第 k 份（k ≥ 1）的关联列 [{a: 主表列, b: 该表列}]
         * @param {boolean} bInner 只保留每份都对上的行
         */
        function join(aDs, aNames, aKeys, bInner) {
                var oBase = aDs[0];
                var baseNum = measures(oBase);
                var aCols = (oBase.columns || []).map(function (c, i) {
                        return { name: c.name, label: lab(c, i), numeric: !!baseNum[i] };
                });
                var mUsed = {};
                aCols.forEach(function (c) { mUsed[normLabel(c.label)] = true; });
                var aParts = [], aSkip = [], aAgg = [], sError = "";
                function keyOf(r, pairs, side) {
                        var parts = pairs.map(function (q) { return normKey(r[q[side]]); });
                        return parts.indexOf("") < 0 ? JSON.stringify(parts) : "";
                }
                aDs.slice(1).forEach(function (d, j) {
                        var k = j + 1;
                        var mKeyA = {}, mKeyB = {};
                        var aK = (aKeys[k] || []).filter(function (p) {
                                if (!p || !oBase.columns[p.a] || !d.columns[p.b] || mKeyA[p.a] || mKeyB[p.b]) {
                                        sError = "「" + aNames[k] + "」的关联列不存在或重复，请重新选择。";
                                        return false;
                                }
                                mKeyA[p.a] = mKeyB[p.b] = true;
                                aCols[p.a].numeric = false;
                                return true;
                        });
                        if (!aK.length) {
                                aSkip.push(aNames[k]);
                                return;
                        }
                        var mNum = measures(d);
                        var aTake = [];
                        (d.columns || []).forEach(function (c, i) {
                                if (mKeyB[i]) { return; }
                                var sLab = lab(c, i);
                                if (mUsed[normLabel(sLab)]) {
                                        sLab = sLab + "·" + aNames[k];
                                }
                                mUsed[normLabel(sLab)] = true;
                                aTake.push(i);
                                aCols.push({ name: uniqueName(aCols, (c.name || "C" + i) + "_" + k), label: sLab, numeric: !!mNum[i] });
                        });
                        var mGroup = {}, bMulti = false;
                        (d.rows || []).forEach(function (r) {
                                var sKey = keyOf(r, aK, "b");
                                if (!sKey) { return; }
                                var g = mGroup[sKey];
                                if (!g) {
                                        g = mGroup[sKey] = { n: 0, vals: aTake.map(function () { return ""; }) };
                                }
                                g.n++;
                                if (g.n > 1) { bMulti = true; }
                                aTake.forEach(function (i, t) {
                                        if (mNum[i]) {
                                                var v = ChartRenderer.normNum(r[i]);
                                                if (!isNaN(v)) {
                                                        g.vals[t] = (g.vals[t] || 0) + v;
                                                        g.hasNumber = true;
                                                }
                                        } else if (g.vals[t] === "" && r[i] !== null && r[i] !== undefined) {
                                                g.vals[t] = r[i];
                                        } else if (r[i] != null && String(r[i]).trim() && String(g.vals[t]) !== String(r[i]) && unitColumn(d.columns[i])) {
                                                g.mixed = true;
                                        }
                                });
                        });
                        if (bMulti) { aAgg.push(aNames[k]); }
                        aParts.push({ keys: aK, take: aTake, group: mGroup, name: aNames[k] });
                });
                var aRows = [], iMatched = 0;
                (oBase.rows || []).forEach(function (r) {
                        var aRow = oBase.columns.map(function (_, i) { return r[i] == null ? "" : r[i]; });
                        var hits = aParts.map(function (p) { return p.group[keyOf(r, p.keys, "a")]; });
                        var bAll = aParts.length > 0 && hits.every(Boolean);
                        if (bAll) { iMatched++; }
                        if (bInner && !bAll && aParts.length) { return; }
                        aParts.forEach(function (p, j) {
                                var g = hits[j];
                                if (g && g.hasNumber && g.mixed) {
                                        sError = "「" + p.name + "」同一关联值含不同单位或币种，请按单位或币种拆分后再汇总。";
                                }
                                if (g && g.hasNumber && g.used) {
                                        sError = "主表多行匹配了「" + p.name + "」的同一组数值，合计会重复。请补充关联列，或先按相同维度汇总。";
                                }
                                if (g) { g.used = true; }
                                p.take.forEach(function (i, t) {
                                        var v = g ? g.vals[t] : "";
                                        aRow.push(typeof v === "number" && g.n > 1 ? Number(v.toPrecision(15)) : v);
                                });
                        });
                        aRows.push(aRow);
                });
                if (sError) {
                        return { status: "ERROR", error: sError, columns: aCols, rows: [], total: 0, matched: 0 };
                }
                var nBase = (oBase.rows || []).length;
                var aNote = ["以「" + aNames[0] + "」为主表，共 " + nBase + " 行，匹配 " + iMatched + " 行，未匹配 " + (nBase - iMatched) + " 行。空关联值不匹配"];
                if (aAgg.length) { aNote.push(aAgg.join("、") + " 同一关联值有多行，已先汇总（数值求和）"); }
                if (aSkip.length) { aNote.push(aSkip.join("、") + " 没选关联列，未参与"); }
                return {
                        name: aNames.join(" × "), status: "OK", columns: aCols, rows: aRows,
                        total: aRows.length, truncated: anyTruncated(aDs), note: aNote.join("；"),
                        matched: iMatched
                };
        }

        function fmtN(n) {
                return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
        }

        /**
         * 20261031（二期方案 §7.1）：单份数据是否只是部分。
         * total > rows → 有确切总数；只有 truncated 标记 → 不知道总数。
         * 报表执行（REPORT_RESULT）页面里只有登记 MAX_ROWS 条样例，措辞单独说"样例"。
         * @returns {null|{rows, total, text}} 完整时为 null
         */
        function truncInfo(oDs, sType) {
                if (!oDs) { return null; }
                var iRows = (oDs.rows || []).length;
                var iTotal = parseInt(oDs.total, 10) || 0;
                if (iTotal > iRows) {
                        return {
                                rows: iRows, total: iTotal,
                                text: sType === "REPORT_RESULT"
                                        ? "只取回 " + fmtN(iRows) + " 行样例（后端共 " + fmtN(iTotal) + " 行）"
                                        : "只取回前 " + fmtN(iRows) + " 行（共 " + fmtN(iTotal) + " 行）"
                        };
                }
                if (oDs.truncated) {
                        return { rows: iRows, total: 0, text: "只取回 " + fmtN(iRows) + " 行，不是全部" };
                }
                return null;
        }

        /**
         * 组合预览上的截断提示：每份被截断的来源一行 + 一行后果说明（按组合方式措辞）。
         * @param {string} sMode append / join / side / single
         * @returns {string[]} 都完整时为空数组
         */
        function truncNotes(aDs, aNames, aTypes, sMode) {
                var aOut = [];
                aDs.forEach(function (d, k) {
                        var o = truncInfo(d, aTypes && aTypes[k]);
                        if (o) { aOut.push("「" + (aNames[k] || d.name || "") + "」" + o.text); }
                });
                if (!aOut.length) { return aOut; }
                aOut.push(sMode === "join"
                        ? "关联和合计都不完整：没对上的行可能只是没取到，合计会偏小。"
                        : (sMode === "append"
                                ? "合计和行数都不完整，只代表已取回的部分。"
                                : "统计和图表只代表已取回的部分。"));
                return aOut;
        }

        /* ---------- 20261031（二期）：发给模型的汇总 —— 与 ZCL_AI_COMBO_SERVICE 同口径 ---------- */

        /** 数值单元格 → 数（空 / 非数 → NaN） */
        function num(v) {
                return ChartRenderer.normNum(v);
        }

        /**
         * 自动选汇总维度：取值个数 2～50 的文字列，优先关联列（aPrefer 里的下标），最多 2 列。
         * @returns {number[]} 列下标
         */
        function autoGroup(oDs, aPrefer) {
                var mNum = numericCols(oDs);
                var aCand = [];
                (oDs.columns || []).forEach(function (c, i) {
                        if (mNum[i]) { return; }
                        var m = {}, n = 0;
                        (oDs.rows || []).some(function (r) {
                                var k = String(r[i] === null || r[i] === undefined ? "" : r[i]).trim();
                                if (k && !m[k]) { m[k] = true; n++; }
                                return n > 50;
                        });
                        if (n >= 2 && n <= 50) {
                                aCand.push({ i: i, pref: (aPrefer || []).indexOf(i) >= 0 ? 0 : 1, n: n });
                        }
                });
                aCand.sort(function (x, y) { return x.pref - y.pref || x.i - y.i; });
                return aCand.slice(0, 2).map(function (x) { return x.i; });
        }

        /**
         * 分组汇总（全量）：按 aBy 列分组，算每组行数与各数值列合计；按第一个数值列从大到小排，
         * 取前 iMax 组，其余合成「其他」。aSkip：不当度量的列（关联列）。
         * @returns {{by: string[], measures: string[], groups: {key: string[], n: number, sums: number[]}[], other: object|null, groupCount: number}}
         */
        function groupSummary(oDs, aBy, iMax, aSkip) {
                var mNum = numericCols(oDs);
                var aM = [];
                // 关联列（aSkip）即使是数字（如工厂 1000）也不当度量求和
                (oDs.columns || []).forEach(function (c, i) {
                        if (mNum[i] && (aBy || []).indexOf(i) < 0 && (aSkip || []).indexOf(i) < 0) { aM.push(i); }
                });
                // 排序用的度量放第一位：取值最多的数值列（金额、数量；工厂 1000 / 2000 这类代码取值很少）
                var fnDistinct = function (ci) {
                        var m = {}, n = 0;
                        (oDs.rows || []).some(function (r) {
                                var k = String(r[ci]);
                                if (!m[k]) { m[k] = true; n++; }
                                return n > 1000;
                        });
                        return n;
                };
                if (aM.length > 1) {
                        var iBest = 0, nBest = -1;
                        aM.forEach(function (ci, t) {
                                var n = fnDistinct(ci);
                                if (n > nBest) { nBest = n; iBest = t; }
                        });
                        aM.unshift(aM.splice(iBest, 1)[0]);
                }
                var mG = {}, aG = [];
                (oDs.rows || []).forEach(function (r) {
                        var aKey = (aBy || []).map(function (i) { return String(r[i] === null || r[i] === undefined ? "" : r[i]).trim(); });
                        var sK = JSON.stringify(aKey);
                        var g = mG[sK];
                        if (!g) {
                                g = mG[sK] = { key: aKey, n: 0, sums: aM.map(function () { return 0; }) };
                                aG.push(g);
                        }
                        g.n++;
                        aM.forEach(function (ci, t) {
                                var v = num(r[ci]);
                                if (!isNaN(v)) { g.sums[t] += v; }
                        });
                });
                aG.forEach(function (g) { g.sums = g.sums.map(function (v) { return Math.round(v * 100) / 100; }); });
                aG.sort(function (x, y) { return (aM.length ? y.sums[0] - x.sums[0] : y.n - x.n) || 0; });
                var iCap = Math.max(1, iMax || 50);
                var oOther = null;
                if (aG.length > iCap) {
                        oOther = { key: ["其他"], n: 0, sums: aM.map(function () { return 0; }), groups: aG.length - iCap };
                        aG.slice(iCap).forEach(function (g) {
                                oOther.n += g.n;
                                g.sums.forEach(function (v, t) { oOther.sums[t] += v; });
                        });
                        oOther.sums = oOther.sums.map(function (v) { return Math.round(v * 100) / 100; });
                }
                return {
                        by: (aBy || []).map(function (i) { return lab(oDs.columns[i], i); }),
                        measures: aM.map(function (i) { return lab(oDs.columns[i], i); }),
                        groups: aG.slice(0, iCap), other: oOther, groupCount: aG.length
                };
        }

        /**
         * 代表性明细：按取值最多的主要数值列取最大、最小各 iEdge 行；总行数 ≤ iAll 时直接给全部。
         * @returns {{all: boolean, by: string, top: Array[], bottom: Array[], rows: Array[]}}
         */
        function edgeRows(oDs, iEdge, iAll) {
                var aRows = oDs.rows || [];
                if (aRows.length <= (iAll || 200)) {
                        return { all: true, by: "", top: [], bottom: [], rows: aRows.slice() };
                }
                var mNum = measures(oDs);
                var ci = -1, nBest = -1;
                (oDs.columns || []).forEach(function (c, i) {
                        if (!mNum[i]) { return; }
                        var m = {}, n = 0;
                        aRows.some(function (r) {
                                var k = String(r[i] === null || r[i] === undefined ? "" : r[i]).trim();
                                if (k && !m[k]) { m[k] = true; n++; }
                                return n > 1000;
                        });
                        if (n > nBest) { nBest = n; ci = i; }
                });
                if (ci < 0) {
                        return { all: false, by: "", top: aRows.slice(0, iEdge * 2), bottom: [], rows: [] };
                }
                var aIdx = aRows.map(function (r, i) { return i; }).filter(function (i) { return !isNaN(num(aRows[i][ci])); });
                aIdx.sort(function (x, y) { return num(aRows[y][ci]) - num(aRows[x][ci]); });
                return {
                        all: false, by: lab(oDs.columns[ci], ci),
                        top: aIdx.slice(0, iEdge).map(function (i) { return aRows[i]; }),
                        bottom: aIdx.slice(-iEdge).reverse().map(function (i) { return aRows[i]; }),
                        rows: []
                };
        }

        /**
         * 二期提交的组合说明（关联列、汇总列都用列名）→ 按说明组合。演示后端与单测用；
         * 真实系统由 ZCL_AI_COMBO_SERVICE 在全量存储行上做同样的事。
         * @param {object} oSpec {mode, inner, keys: [null, [{a: 列名, b: 列名}]...]}
         */
        function combineBySpec(aDs, aNames, oSpec) {
                var idx = function (oDs, sName) {
                        var n = normLabel(sName);
                        for (var i = 0; i < (oDs.columns || []).length; i++) {
                                if (normLabel(oDs.columns[i].name) === n) { return i; }
                        }
                        return -1;
                };
                if (oSpec.mode === "append") {
                        return append(aDs, aNames);
                }
                var aKeys = (oSpec.keys || []).map(function (aK, k) {
                        return k === 0 || !aDs[k] ? [] : (aK || []).map(function (p) {
                                return { a: idx(aDs[0], p.a), b: idx(aDs[k], p.b) };
                        });
                });
                return join(aDs, aNames, aKeys, !!oSpec.inner);
        }

        /** 并排模式导出：各表依次写进一个 CSV，表与表之间空一行、前面写表名 */
        function sideCsv(aDs, aNames) {
                return aDs.map(function (d, k) {
                        return ChartRenderer.toDelimited({ columns: [{ label: aNames[k] || d.name }], rows: [] }, ",") + "\r\n" +
                                ChartRenderer.toDelimited(d, ",");
                }).join("\r\n\r\n");
        }

        function isLgortCol(c) {
                if (!c) { return false; }
                return /^LGORT$/i.test(String(c.name || "").trim()) ||
                        /^(库位|庫位|仓码|倉碼|库存地点|庫存地點)$/.test(String(c.label || "").trim());
        }

        function isRateOrPriceCol(c) {
                if (!c) { return false; }
                var sName = String(c.name || "").trim().toUpperCase();
                var sLbl = String(c.label || "").trim();
                return sName === "_DIFF_RATE" || /^(NETPR|STPRS|VERPR|KBETR)$/.test(sName) ||
                        /(PRICE|RATE|PCT|RATIO)/.test(sName) ||
                        /(单价|單價|差异率|差異率|占比|百分比|%)/.test(sLbl);
        }

        function fmtCalcNum(v) {
                if (typeof v !== "number" || !isFinite(v)) { return ""; }
                var r = Math.round(v * 1000) / 1000;
                return Object.is(r, -0) ? "0" : String(r);
        }

        /**
         * V1.0 §8 库存与需求对账模板（与后端 ZCL_AI_COMBO_SERVICE=>apply_reconcile 同口径）：
         *  · 固定计算：差额 = 需求 - 可用 - 有效在途；缺口 = max(差额, 0)；绝对差额；差异率（基数 0 → 不可计算）
         *  · 缺失值绝不填 0：需求有/可用缺 → 待核实；需求缺/可用有 → 仅库存侧有记录
         *  · 粒度护栏：需求缺库位且库存含库位时，未传 allowPlantRollup=true 明确要求确认
         *  · 截断护栏：任一来源 truncated=true 时拒绝全量排名
         *  · 完整先计算再稳定排名（SHORTAGE / ABS_DIFF / DIFF），并列按关联键升序
         */
        function reconcile(aDs, aNames, oOpt) {
                oOpt = Object.assign({}, oOpt);
                oOpt.demandCol = oOpt.demandCol || oOpt.demand_col;
                oOpt.availCol = oOpt.availCol || oOpt.avail_col;
                oOpt.transitCol = oOpt.transitCol || oOpt.transit_col;
                oOpt.rateBase = oOpt.rateBase || oOpt.rate_base;
                oOpt.sortBy = oOpt.sortBy || oOpt.sort_by;
                oOpt.allowPlantRollup = oOpt.allowPlantRollup === true || oOpt.allow_plant_rollup === true;
                if (!Array.isArray(aDs) || aDs.length < 2 || aDs.length > 3 || aDs.some(function (d) { return !d || !Array.isArray(d.columns) || !Array.isArray(d.rows); })) {
                        return { status: "ERROR", error: "对账需要需求、库存两份完整来源，可另附一份在途表", columns: [], rows: [] };
                }
                var aTruncNames = [];
                aDs.forEach(function (d, i) {
                        if (d && d.truncated) { aTruncNames.push((aNames && aNames[i]) || d.name || ("来源" + (i + 1))); }
                });
                if (aTruncNames.length) {
                        return {
                                status: "ERROR",
                                code: "TRUNCATED_SOURCE",
                                error: "来源数据已截断（" + aTruncNames.join("、") + "），不能基于部分数据做全量对账排名，请缩小范围后重跑。",
                                columns: [], rows: [],
                                reconcile: { counters: { truncatedSources: aTruncNames.length } }
                        };
                }

                var oDem = aDs[0], oInv = aDs[1], oTrn = aDs[2] || null;
                var findCol = function (oDs, sCol) {
                        if (!oDs || !sCol) { return -1; }
                        var n = normLabel(sCol);
                        for (var i = 0; i < (oDs.columns || []).length; i++) {
                                if (normLabel(oDs.columns[i].name) === n || normLabel(oDs.columns[i].label) === n) { return i; }
                        }
                        return -1;
                };
                var aKeyNames = Array.isArray(oOpt.keys) && oOpt.keys.length
                        ? oOpt.keys
                        : suggestKeys(oDem, oInv).map(function (p) { return { a: oDem.columns[p.a].name, b: oInv.columns[p.b].name }; });
                if (!aKeyNames.length) {
                        return { status: "ERROR", error: "缺少共同关联维度（如工厂/库位/物料）", columns: [], rows: [] };
                }
                var aKeyA = aKeyNames.map(function (p) { return findCol(oDem, p.a || p); });
                var aKeyB = aKeyNames.map(function (p) { return findCol(oInv, p.b || p.a || p); });
                var aKeyC = oTrn ? aKeyNames.map(function (p) { return findCol(oTrn, p.c || p.b || p.a || p); }) : [];
                if (aKeyA.some(function (i) { return i < 0; }) || aKeyB.some(function (i) { return i < 0; }) ||
                    (oTrn && aKeyC.some(function (i) { return i < 0; }))) {
                        return { status: "ERROR", error: "关联键在来源表中不存在，请核对字段名", columns: [], rows: [] };
                }

                // 粒度护栏：需求表缺库位而库存表含库位，未确认按工厂汇总前禁止把工厂需求分发到每个库位
                var bKeyHasLgort = aKeyA.some(function (i) { return isLgortCol(oDem.columns[i]); });
                if (!bKeyHasLgort && !oOpt.allowPlantRollup) {
                        var bDemLg = (oDem.columns || []).some(isLgortCol);
                        var bInvLg = (oInv.columns || []).some(isLgortCol);
                        if (!bDemLg && bInvLg) {
                                return {
                                        status: "ERROR",
                                        code: "GRANULARITY_CONFIRM",
                                        error: "需求表缺少库位维度而库存表包含库位，请先确认是否按工厂汇总核对（确认后设置 allowPlantRollup=true），系统不会将工厂需求分发到每个库位。",
                                        columns: [], rows: []
                                };
                        }
                }

                var iDemVal = findCol(oDem, oOpt.demandCol || "DEMAND");
                var iAvlVal = findCol(oInv, oOpt.availCol || "AVAIL");
                var iTrnVal = oTrn
                        ? findCol(oTrn, oOpt.transitCol || "TRANSIT")
                        : (oOpt.transitCol ? findCol(oInv, oOpt.transitCol) : -1);
                var iCutoffCol = oOpt.cutoffCol && oTrn ? findCol(oTrn, oOpt.cutoffCol) : -1;
                var sCutoff = oOpt.cutoffDate ? normKey(oOpt.cutoffDate) : "";
                var bNoTransit = oOpt.confirmedNoTransit === true || oOpt.confirmed_no_transit === true;
                if ((bNoTransit && (oTrn || oOpt.transitCol)) || ((oTrn || oOpt.transitCol) && iTrnVal < 0) ||
                    (!oTrn && iTrnVal === iAvlVal && iAvlVal >= 0) || (sCutoff && iCutoffCol < 0)) {
                        return { status: "ERROR", error: "请核对在途来源、在途数量列及截止日期列，不能重复使用可用库存列", columns: [], rows: [] };
                }
                if (iDemVal < 0 || iAvlVal < 0) {
                        return { status: "ERROR", error: "未找到需求列或可用库存列，请核对列名", columns: [], rows: [] };
                }

                if (isRateOrPriceCol(oDem.columns[iDemVal]) || isRateOrPriceCol(oInv.columns[iAvlVal]) ||
                    (iTrnVal >= 0 && isRateOrPriceCol((oTrn || oInv).columns[iTrnVal])) ||
                    aKeyA.includes(iDemVal) || aKeyB.includes(iAvlVal) || (oTrn ? aKeyC : aKeyB).includes(iTrnVal)) {
                        return { status: "ERROR", error: "对账数量列不能使用单价、百分比或关联键", columns: [], rows: [] };
                }

                // 各来源按相同维度先汇总，检测数量单位冲突
                var bMissingKey = false;
                var aggSource = function (oDs, aK, iVal, sSrcName, iCutCol, sCutMax) {
                        var m = Object.create(null);
                        var iUnit = findCol(oDs, oOpt.unitCol || "MEINS");
                        if (iUnit < 0) {
                                iUnit = oDs.columns.findIndex(function (c) {
                                        return unitColumn(c) && !/^(WAERS|CURRENCY)$/i.test(c.name) &&
                                                !/^(币种|幣別|币别|货币|貨幣)$/.test(c.label);
                                });
                        }
                        var iUnitConflicts = 0;
                        (oDs.rows || []).forEach(function (r) {
                                if (iCutCol >= 0 && sCutMax) {
                                        var sDt = normKey(r[iCutCol]);
                                        if (!sDt || sDt > sCutMax) { return; }
                                }
                                var aParts = aK.map(function (ci) { return normKey(r[ci]); });
                                if (aParts.indexOf("") >= 0) { bMissingKey = true; return; }
                                var sk = JSON.stringify(aParts);
                                var g = m[sk];
                                if (!g) {
                                        g = m[sk] = {
                                                keyCells: aK.map(function (ci) { return r[ci] == null ? "" : String(r[ci]); }),
                                                tieKey: aParts.join("|"),
                                                count: 0, sum: 0, hasNum: false, unit: ""
                                        };
                                }
                                g.count++;
                                if (iUnit >= 0) {
                                        var su = String(r[iUnit] || "").trim().toUpperCase();
                                        if (!su) { iUnitConflicts++; }
                                        else {
                                                if (!g.unit) { g.unit = su; }
                                                else if (g.unit !== su) { g.mixed = true; iUnitConflicts++; }
                                        }
                                }
                                var raw = r[iVal];
                                var v = ChartRenderer.normNum(raw);
                                if (!Number.isFinite(v) || /%/.test(String(raw))) { g.invalid = true; }
                                else { g.sum += v; g.hasNum = true; }
                        });
                        return { map: m, unitConflicts: iUnitConflicts, name: sSrcName };
                };

                var gDem = aggSource(oDem, aKeyA, iDemVal, (aNames && aNames[0]) || oDem.name || "需求表", -1, "");
                var gInv = aggSource(oInv, aKeyB, iAvlVal, (aNames && aNames[1]) || oInv.name || "库存表", -1, "");
                var gTrn = oTrn && iTrnVal >= 0
                        ? aggSource(oTrn, aKeyC, iTrnVal, (aNames && aNames[2]) || oTrn.name || "在途表", iCutoffCol, sCutoff)
                        : (!oTrn && iTrnVal >= 0 ? aggSource(oInv, aKeyB, iTrnVal, (aNames && aNames[1]) || oInv.name || "库存表", -1, "") : null);

                if (bMissingKey) {
                        return { status: "ERROR", error: "对账关联列存在空值，请核实来源后重试", columns: [], rows: [] };
                }
                var iUnitErr = gDem.unitConflicts + gInv.unitConflicts + (gTrn ? gTrn.unitConflicts : 0);
                if (iUnitErr > 0) {
                        return {
                                status: "ERROR",
                                code: "UNIT_CONFLICT",
                                error: "同一对账维度的单位缺失或不一致（" + iUnitErr + " 处），请将单位/币种加入关联维度拆分后再对账。",
                                columns: [], rows: [],
                                reconcile: { counters: { unitConflicts: iUnitErr } }
                        };
                }

                // 收集全外连接键集
                var mAllKeys = Object.create(null);
                var aAllKeys = [];
                [gDem.map, gInv.map, gTrn ? gTrn.map : null].forEach(function (mp) {
                        if (!mp) { return; }
                        Object.keys(mp).forEach(function (sk) {
                                if (!mAllKeys[sk]) {
                                        mAllKeys[sk] = mp[sk];
                                        aAllKeys.push(sk);
                                }
                        });
                });

                var sRateBase = String(oOpt.rateBase || "DEMAND").toUpperCase() === "AVAIL" ? "AVAIL" : "DEMAND";
                var sSortBy = String(oOpt.sortBy || "SHORTAGE").toUpperCase();
                if (["SHORTAGE", "ABS_DIFF", "DIFF"].indexOf(sSortBy) < 0) { sSortBy = "SHORTAGE"; }
                var sFormula = "差额 = 需求量 - 可用库存 - 有效在途；缺口 = max(差额, 0)；差异率基数为 0 时显示不可计算";

                if (bNoTransit) { sFormula += "（已确认无在途，按零计算）"; }
                var aCols = aKeyA.map(function (ci) {
                        var c = oDem.columns[ci];
                        return { name: c.name, label: lab(c, ci), numeric: false };
                });
                aCols.push(
                        { name: "_DEMAND", label: "需求量", numeric: true },
                        { name: "_AVAIL", label: "可用库存", numeric: true },
                        { name: "_TRANSIT", label: "有效在途", numeric: true },
                        { name: "_DIFF", label: "差额", numeric: true },
                        { name: "_ABS_DIFF", label: "绝对差额", numeric: true },
                        { name: "_SHORTAGE", label: "缺口", numeric: true },
                        { name: "_SURPLUS", label: "富余", numeric: true },
                        { name: "_DIFF_RATE", label: "差异率", numeric: false, nonAdditive: true },
                        { name: "_RECON_STATUS", label: "对账状态", numeric: false }
                );

                var oCounters = {
                        total: 0, shortage: 0, surplus: 0, balanced: 0,
                        pending: 0, stockOnly: 0, duplicateFanout: 0, unitConflicts: 0, truncatedSources: 0
                };
                var aEntries = [];
                aAllKeys.forEach(function (sk, idx0) {
                        var d = gDem.map[sk], inv = gInv.map[sk], trn = gTrn ? gTrn.map[sk] : null;
                        var units = [d, inv, trn].filter(Boolean).map(function (g) { return g.unit; });
                        if (units.some(function (u) { return u !== units[0]; })) {
                                oCounters.unitConflicts++;
                        }
                        var aKeyCells = (d || inv || trn).keyCells;
                        var sTie = (d || inv || trn).tieKey;
                        var bHasD = !!(d && d.hasNum && !d.invalid);
                        var bHasA = !!(inv && inv.hasNum && !inv.invalid);
                        var nD = bHasD ? d.sum : null;
                        var nA = bHasA ? inv.sum : null;
                        var nT = trn && trn.hasNum && !trn.invalid ? trn.sum : (bNoTransit ? 0 : null);

                        var sDiff = "", sAbs = "", sShort = "", sSurp = "", sRate = "", sStatus = "";
                        var iBucket = 1, nPrimary = 0;
                        if (bHasD && bHasA && nT !== null) {
                                var nDiff = nD - nA - nT;
                                // 消除浮点相减产生的尾差，避免显示“缺口 0”。
                                if (Math.abs(nDiff) <= Number.EPSILON * (Math.abs(nD) + Math.abs(nA) + Math.abs(nT))) { nDiff = 0; }
                                var nAbs = Math.abs(nDiff);
                                var nShort = nDiff > 0 ? nDiff : 0;
                                var nSurp = nDiff < 0 ? -nDiff : 0;
                                var nBase = sRateBase === "AVAIL" ? nA : nD;
                                sDiff = fmtCalcNum(nDiff);
                                sAbs = fmtCalcNum(nAbs);
                                sShort = fmtCalcNum(nShort);
                                sSurp = fmtCalcNum(nSurp);
                                sRate = nBase === 0 ? "不可计算" : fmtCalcNum((nDiff * 100) / nBase) + "%";
                                if (nShort > 0) { sStatus = "缺口"; oCounters.shortage++; }
                                else if (nSurp > 0) { sStatus = "富余"; oCounters.surplus++; }
                                else { sStatus = "平衡"; oCounters.balanced++; }
                                iBucket = 0;
                                nPrimary = sSortBy === "ABS_DIFF" ? nAbs : (sSortBy === "DIFF" ? nDiff : nShort);
                        } else if (!d && bHasA) {
                                sStatus = "仅库存侧有记录";
                                oCounters.stockOnly++;
                                iBucket = 2;
                        } else {
                                sStatus = "待核实";
                                oCounters.pending++;
                                iBucket = 1;
                        }
                        var aRow = aKeyCells.concat([
                                bHasD ? fmtCalcNum(nD) : "",
                                bHasA ? fmtCalcNum(nA) : "",
                                nT !== null ? fmtCalcNum(nT) : "",
                                sDiff, sAbs, sShort, sSurp, sRate, sStatus
                        ]);
                        aEntries.push({
                                row: aRow,
                                bucket: iBucket,
                                primary: nPrimary,
                                tieKey: sTie,
                                idx: idx0,
                                trace: {
                                        keys: aKeyA.map(function (ci, k) { return { name: lab(oDem.columns[ci], ci), value: aKeyCells[k] }; }),
                                        counts: {
                                                demandRows: d ? d.count : 0,
                                                availRows: inv ? inv.count : 0,
                                                transitRows: trn ? trn.count : 0
                                        },
                                        values: { demand: bHasD ? nD : null, avail: bHasA ? nA : null, transit: nT, diff: sDiff, shortage: sShort, diffRate: sRate, status: sStatus },
                                        formula: sFormula
                                }
                        });
                });

                if (oCounters.unitConflicts > 0) {
                        return {
                                status: "ERROR",
                                code: "UNIT_CONFLICT",
                                error: "需求、库存或在途表存在 " + oCounters.unitConflicts + " 组单位不一致，请先统一或按单位拆分后再对账。",
                                columns: [], rows: [],
                                reconcile: { counters: oCounters }
                        };
                }

                // 全量先算后排：主值降序，并列按关联键（工厂/库位/物料）升序稳定排序
                aEntries.sort(function (x, y) {
                        if (x.bucket !== y.bucket) { return x.bucket - y.bucket; }
                        if (y.primary !== x.primary) { return y.primary - x.primary; }
                        if (x.tieKey !== y.tieKey) { return x.tieKey < y.tieKey ? -1 : 1; }
                        return x.idx - y.idx;
                });

                oCounters.total = aEntries.length;
                var aSrcMeta = aDs.map(function (d, i) {
                        return {
                                name: (aNames && aNames[i]) || (d && d.name) || ("来源" + (i + 1)),
                                artifactId: (oOpt.artifactIds && oOpt.artifactIds[i]) || (d && d.artifactId) || "",
                                rows: (d && d.rows) ? d.rows.length : 0,
                                truncated: !!(d && d.truncated)
                        };
                });
                return {
                        name: oOpt.title || "库存与需求对账表",
                        status: "OK",
                        columns: aCols,
                        rows: aEntries.map(function (e) { return e.row; }),
                        rowTraces: aEntries.map(function (e) { return e.trace; }),
                        total: aEntries.length,
                        truncated: false,
                        reconcile: {
                                enabled: true,
                                formula: sFormula,
                                sortBy: sSortBy,
                                rateBase: sRateBase,
                                sources: aSrcMeta,
                                counters: oCounters
                        },
                        note: "对账完成（" + sFormula + "）：缺口 " + oCounters.shortage + " 项、富余 " + oCounters.surplus +
                                " 项、平衡 " + oCounters.balanced + " 项、待核实 " + oCounters.pending + " 项、仅库存侧 " + oCounters.stockOnly + " 项。"
                };
        }

        return {
                SRC_LABEL: SRC_LABEL,
                normKey: normKey,
                isNonMeasure: isNonMeasure,
                isRateOrPriceCol: isRateOrPriceCol,
                suggestKeys: suggestKeys,
                suggestMode: suggestMode,
                append: append,
                join: join,
                reconcile: reconcile,
                sideCsv: sideCsv,
                truncInfo: truncInfo,
                truncNotes: truncNotes,
                autoGroup: autoGroup,
                groupSummary: groupSummary,
                edgeRows: edgeRows,
                combineBySpec: combineBySpec,
                label: lab
        };
});
