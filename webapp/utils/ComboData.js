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

        return {
                SRC_LABEL: SRC_LABEL,
                normKey: normKey,
                isNonMeasure: isNonMeasure,
                suggestKeys: suggestKeys,
                suggestMode: suggestMode,
                append: append,
                join: join,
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
