sap.ui.define([], function () {
        "use strict";

        /**
         * 文本格式化工具集
         * 职责：HTML 转义 + 轻量 Markdown 转 HTML（用于聊天气泡渲染）
         *
         * 安全说明：所有内容在进入 HTML 前【先整体转义】，
         * 之后插入的标签全部由本文件构造，不存在 XSS 注入路径。
         */
        var Formatter = {

                /**
                 * HTML 特殊字符转义
                 * @param {string} sText 原始文本
                 * @returns {string} 转义后的文本
                 */
                escapeHtml: function (sText) {
                        if (sText === undefined || sText === null) {
                                return "";
                        }
                        return String(sText)
                                .replace(/&/g, "&amp;")
                                .replace(/</g, "&lt;")
                                .replace(/>/g, "&gt;")
                                .replace(/"/g, "&quot;")
                                .replace(/'/g, "&#39;");
                },

                /**
                 * 轻量 Markdown 转 HTML
                 * 支持：围栏代码块```、行内代码`x`、粗体、斜体、标题、
                 *       无序/有序列表、引用、链接、图片![alt](url)、
                 *       表格(| a | b | + |---|---| 分隔行)、换行
                 * @param {string} sMarkdown Markdown 文本
                 * @param {object[]} [aDatasets] 消息附带的结构化表格，用于跳过正文里的重复预览
                 * @returns {string} HTML 文本
                 */
                markdownToHtml: function (sMarkdown, aDatasets) {
                        var that = this;
                        if (!sMarkdown) {
                                return "";
                        }

                        // 20261110（11.10 #08）：回答末尾的选项行「[[选项: A | B]]」由界面画成按钮，正文不显示
                        sMarkdown = this.stripRepeatedTables(String(sMarkdown).replace(/\n?[ \t]*\[\[\s*选项\s*[:：][^\]\n]*\]\][ \t]*\s*$/, ""), aDatasets);
                        if (!sMarkdown) {
                                return "";
                        }

                        // 1. 整体转义（关键安全步骤）
                        var sEscaped = this.escapeHtml(sMarkdown);

                        // 2. 按围栏代码块切分：代码块内容保持原样，仅文本段做行内格式化
                        //    正则作用于已转义文本，``` 不含特殊字符，可正常匹配
                        var aSegments = sEscaped.split(/(```[\w-]*\r?\n[\s\S]*?```)/g);
                        var aHtml = [];

                        aSegments.forEach(function (sSeg) {
                                if (!sSeg) {
                                        return;
                                }
                                var mCode = sSeg.match(/^```([\w-]*)\r?\n([\s\S]*?)```$/);
                                if (mCode) {
                                        // 围栏代码块 → 带复制按钮的包裹层 + <pre><code>
                                        //（携带语言标记，供 CSS 角标与 highlight.js 使用；
                                        //  复制按钮为原生元素，事件由控制器在 document 上委托处理）
                                        aHtml.push(
                                                '<div class="codeWrap">' +
                                                '<button type="button" class="codeCopyBtn" title="复制代码">复制</button>' +
                                                "<pre" + (mCode[1] ? ' data-lang="' + mCode[1] + '"' : "") +
                                                "><code" + (mCode[1] ? ' class="language-' + mCode[1] + '"' : "") + ">" +
                                                mCode[2].replace(/\r?\n$/, "") + "</code></pre></div>"
                                        );
                                } else {
                                        aHtml.push(that._formatInline(sSeg));
                                }
                        });

                        return aHtml.join("");
                },

                /**
                 * 去掉正文里与附带数据集重复的 Markdown 预览表（流式输出前即可剔除，避免边打边闪）
                 * @param {string} sMarkdown Markdown 文本
                 * @param {object[]} [aDatasets] 消息附带的结构化表格
                 * @returns {string} 过滤后的 Markdown 文本
                 */
                stripRepeatedTables: function (sMarkdown, aDatasets) {
                        var that = this;
                        if (!sMarkdown || !Array.isArray(aDatasets) || !aDatasets.length) {
                                return sMarkdown || "";
                        }
                        var fnPlain = function (sCell) {
                                return that._inline(that.escapeHtml(sCell.trim())).replace(/<[^>]*>/g, "").trim();
                        };
                        var fnCells = function (sRow) {
                                return sRow.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(fnPlain);
                        };
                        var fnIsPipe = function (sLine) {
                                return /^\s*\|.*\|\s*$/.test(sLine);
                        };
                        var fnIsSep = function (sLine) {
                                return /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(sLine) &&
                                        sLine.indexOf("-") >= 0 && sLine.indexOf("|") >= 0;
                        };
                        var fnRepeats = function (aBuf) {
                                if (aBuf.length < 3 || !fnIsSep(aBuf[1])) {
                                        return false;
                                }
                                var aHead = fnCells(aBuf[0]);
                                var aRows = aBuf.slice(2).map(fnCells);
                                return aDatasets.some(function (d) {
                                        return d && d.status === "OK" && Array.isArray(d.columns) && Array.isArray(d.rows) &&
                                                d.columns.length === aHead.length && d.rows.length >= aRows.length &&
                                                d.columns.every(function (c, i) {
                                                        return aHead[i] === that.escapeHtml(c.label).trim() || aHead[i] === that.escapeHtml(c.name).trim();
                                                }) && aRows.every(function (r, i) {
                                                        return aHead.every(function (_, j) {
                                                                return (r[j] || "") === that.escapeHtml(d.rows[i][j]).trim();
                                                        });
                                                });
                                });
                        };
                        return String(sMarkdown).split(/(```[\w-]*\r?\n[\s\S]*?```)/g).map(function (sSeg) {
                                if (/^```/.test(sSeg)) {
                                        return sSeg;
                                }
                                var aOut = [], aBuf = [];
                                var fnFlush = function () {
                                        if (aBuf.length && !fnRepeats(aBuf)) {
                                                aOut.push.apply(aOut, aBuf);
                                        }
                                        aBuf = [];
                                };
                                sSeg.split(/\r?\n/).forEach(function (sLine) {
                                        if (fnIsPipe(sLine)) {
                                                aBuf.push(sLine);
                                        } else {
                                                fnFlush();
                                                aOut.push(sLine);
                                        }
                                });
                                fnFlush();
                                return aOut.join("\n");
                        }).join("");
                },

                /**
                 * 文本段行内格式化（代码块之外的 Markdown 元素）
                 * @param {string} sText 已转义的文本段
                 * @returns {string} HTML
                 */
                _formatInline: function (sText) {
                        var that = this;

                        // ---- V10: Markdown 表格（表头行 + |---|---| 分隔行 + 数据行）----
                        // 连续的 | 行先收集，出现合法分隔行即整块转 <table>；
                        // 流式输出期间分隔行未生成前按普通文本渲染（不完整表格不闪断）
                        var aTableBuf = [];

                        function isPipeRow(sLine) {
                                return /^\s*\|.*\|\s*$/.test(sLine);
                        }

                        function isSepRow(sLine) {
                                // 形如 | --- | :---: | 的分隔行：仅含 | - : 与空白，且至少一个 -
                                return /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(sLine) &&
                                        sLine.indexOf("-") >= 0 && sLine.indexOf("|") >= 0;
                        }

                        function tableCells(sRow) {
                                return sRow.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(function (sCell) {
                                        return that._inline(sCell.trim());
                                });
                        }

                        function flushTable() {
                                if (!aTableBuf.length) {
                                        return;
                                }
                                if (aTableBuf.length >= 2 && isSepRow(aTableBuf[1])) {
                                        var aHead = tableCells(aTableBuf[0]);
                                        var aRows = aTableBuf.slice(2).map(tableCells);
                                        aTableBuf = [];
                                        var sHtml = '<div class="mdTableWrap"><table class="mdTable"><thead><tr>';
                                        aHead.forEach(function (sCell) {
                                                sHtml += "<th>" + sCell + "</th>";
                                        });
                                        sHtml += "</tr></thead><tbody>";
                                        aRows.forEach(function (aCells) {
                                                sHtml += "<tr>";
                                                aHead.forEach(function (sUnused, idx) {
                                                        sHtml += "<td>" + (aCells[idx] || "") + "</td>";
                                                });
                                                sHtml += "</tr>";
                                        });
                                        sHtml += "</tbody></table></div>";
                                        // V16：表格下方数据工具条（生成图表/复制/CSV），事件由控制器在 document 上委托
                                        if (aRows.length) {
                                                sHtml += that.dataToolsHtml(undefined, "", "筛选数据");
                                        }
                                        aOut.push(sHtml);
                                } else {
                                        // 不是合法表格 → 还原为普通段落（竖线转义避免被再次解析）
                                        aTableBuf.forEach(function (sRow) {
                                                aOut.push("<p>" + that._inline(sRow.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").join("&#124;")) + "</p>");
                                        });
                                }
                                aTableBuf = [];
                        }

                        // 按"块"切分：连续行组成段落/列表/引用/表格
                        var aLines = sText.split(/\r?\n/);
                        var aOut = [];
                        var sListType = null; // "ul" | "ol" | null
                        var sQuoteOpen = false;
                        var sParaBuf = [];

                        function flushPara() {
                                if (sParaBuf.length) {
                                        aOut.push("<p>" + sParaBuf.join("<br/>") + "</p>");
                                        sParaBuf = [];
                                }
                        }

                        function closeList() {
                                if (sListType) {
                                        aOut.push("</" + sListType + ">");
                                        sListType = null;
                                }
                        }

                        function closeQuote() {
                                if (sQuoteOpen) {
                                        aOut.push("</blockquote>");
                                        sQuoteOpen = false;
                                }
                        }

                        function flushBlocks() {
                                flushTable();
                                flushPara();
                        }

                        aLines.forEach(function (sLine) {
                                var s = sLine;

                                // 表格行：先收集（表头/分隔/数据行），遇到普通行时整体输出
                                if (isPipeRow(s)) {
                                        flushPara(); closeList(); closeQuote();
                                        aTableBuf.push(s.trim());
                                        return;
                                }
                                flushTable();

                                // 标题 # ~ ######
                                var mHead = s.match(/^(#{1,6})\s+(.*)$/);
                                if (mHead) {
                                        flushPara(); closeList(); closeQuote();
                                        var iLevel = mHead[1].length;
                                        aOut.push("<h" + iLevel + ">" + that._inline(mHead[2]) + "</h" + iLevel + ">");
                                        return;
                                }

                                // 无序列表
                                var mUl = s.match(/^\s*[-*]\s+(.*)$/);
                                if (mUl) {
                                        flushPara(); closeQuote();
                                        if (sListType !== "ul") { closeList(); aOut.push("<ul>"); sListType = "ul"; }
                                        aOut.push("<li>" + that._inline(mUl[1]) + "</li>");
                                        return;
                                }

                                // 有序列表
                                var mOl = s.match(/^\s*\d+[.)]\s+(.*)$/);
                                if (mOl) {
                                        flushPara(); closeQuote();
                                        if (sListType !== "ol") { closeList(); aOut.push("<ol>"); sListType = "ol"; }
                                        aOut.push("<li>" + that._inline(mOl[1]) + "</li>");
                                        return;
                                }

                                // 引用
                                var mQuote = s.match(/^\s*&gt;\s?(.*)$/); // ">" 已被转义为 &gt;
                                if (mQuote) {
                                        flushPara(); closeList();
                                        if (!sQuoteOpen) { aOut.push("<blockquote>"); sQuoteOpen = true; }
                                        aOut.push("<p>" + that._inline(mQuote[1]) + "</p>");
                                        return;
                                }

                                // 空行：段落结束
                                if (!s.trim()) {
                                        flushPara(); closeList(); closeQuote();
                                        return;
                                }

                                // 普通文本行 → 累积为段落
                                closeList(); closeQuote();
                                sParaBuf.push(that._inline(s));
                        });

                        flushTable(); flushPara(); closeList(); closeQuote();
                        return aOut.join("");
                },

                /**
                 * 行内元素：行内代码、粗体、斜体、图片、链接
                 * V10: 支持 ![alt](url) 图片（http/https/data:image 协议白名单），
                 *      必须先于链接规则执行（否则会被当作 [text](url) 吃掉 !）
                 * V14（XSS 修复）：URL 排除危险字符 "<>，alt/text/src 属性值转义
                 * @param {string} sText 已转义文本
                 * @returns {string} HTML
                 */
                _inline: function (sText) {
                        var that = this;
                        return sText
                                .replace(/`([^`\n]+)`/g, "<code>$1</code>")
                                .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
                                .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
                                // 图片：URL 排除 "<>，alt 二次转义
                                .replace(/!\[([^\]]*)\]\((https?:[^)\s"<>]+|data:image\/[^)\s"<>]+)\)/g, function (sAll, sAlt, sSrc) {
                                        var sAltEsc = that.escapeHtml(sAlt);
                                        return '<img class="mdImg" src="' + sSrc + '" alt="' + sAltEsc + '" loading="lazy"/>';
                                })
                                // 链接：URL 排除 "<>，text 二次转义
                                .replace(/\[([^\]]+)\]\((https?:[^)\s"<>]+)\)/g, function (sAll, sText, sHref) {
                                        var sTextEsc = that.escapeHtml(sText);
                                        return '<a href="' + sHref + '" target="_blank" rel="noopener">' + sTextEsc + '</a>';
                                });
                },

                /**
                 * V16：数据工具条（表格下方）。不自动画图 —— 由用户点击"生成图表"选择图形。
                 * @param {string} [sDsIdx] 数据集下标（分析结果表格携带；Markdown 表格为空，按 DOM 位置定位）
                 * @param {string} [sHint] 右侧提示（后端推荐的图形）
                 * @param {string} [sAllText] 20261024：给了就加「查看全部」主按钮（data-act="all"）
                 * @param {boolean} [bSched] 20261104：结果卡加「设为定时」（data-act="sched-add"）
                 * @param {string} [sRelay] 20261105（报表接力）：给了就加「和结果 X 一起分析」（data-act="relay-join"，X = 来源结果短号）
                 * @param {string} [sCsvText] 自定义 CSV 导出按钮文字
                 * @param {object|boolean} [oComboOpt] V3.0：仅正式报表结果传 {art, picked} 显示「+ 一起分析」/「已选 ✓」
                 * @returns {string} HTML（动态文本都经 escapeHtml）
                 */
                dataToolsHtml: function (sDsIdx, sHint, sAllText, bSched, sRelay, sCsvText, oComboOpt) {
                        var sDs = sDsIdx === undefined ? "" : ' data-ds="' + String(parseInt(sDsIdx, 10) || 0) + '"';
                        var bCombo = !!oComboOpt;
                        var bPicked = !!(oComboOpt && oComboOpt.picked);
                        var sArtAttr = oComboOpt && oComboOpt.art ? ' data-art="' + this.escapeHtml(oComboOpt.art) + '"' : "";
                        // 20261024：大结果集只画了预览时，最前面加「查看全部 N 行」（打开分页查看器），它当主按钮
                        return '<div class="dataTools"' + sDs + ">" +
                                (sAllText ? '<button type="button" class="dtBtn dtPrimary" data-act="all">' + this.escapeHtml(sAllText) + "</button>" : "") +
                                '<button type="button" class="dtBtn' + (sAllText ? "" : " dtPrimary") + '" data-act="chart">生成图表</button>' +
                                '<button type="button" class="dtBtn" data-act="copy">复制表格</button>' +
                                '<button type="button" class="dtBtn" data-act="csv">' + this.escapeHtml(sCsvText || "导出 CSV") + "</button>" +
                                (bCombo ? '<button type="button" class="dtBtn dtCombo' + (bPicked ? " dtComboOn" : "") + '" data-act="combo-add"' + sArtAttr +
                                        ' title="' + (bPicked ? "点击移出一起分析" : "选入输入框上方，和其他报表一起发给模型分析") + '">' +
                                        (bPicked ? "已选 ✓" : "+ 一起分析") + "</button>" : "") +
                                (bSched ? '<button type="button" class="dtBtn dtSched" data-act="sched-add" title="按这次的参数定时运行（日期可改成相对日期）">设为定时</button>' : "") +
                                (sRelay ? '<button type="button" class="dtBtn dtRelay" data-act="relay-join" title="把上一份报表和这份报表一起加入输入框上方，直接对比提问">和结果 ' +
                                        this.escapeHtml(sRelay) + " 一起分析</button>" : "") +
                                (sHint ? '<span class="dtHint">' + this.escapeHtml(sHint) + "</span>" : "") +
                                "</div>";
                },

                /**
                 * 时间格式化：YYYYMMDDHHMMSS → MM-dd HH:mm
                 * @param {string} sTime ABAP 14 位时间戳或空（空则取当前时间）
                 * @returns {string} 展示文本
                 */
                formatTime: function (sTime) {
                        var s = String(sTime || "");
                        if (/^\d{14}$/.test(s)) {
                                return s.substring(4, 6) + "-" + s.substring(6, 8) + " " +
                                        s.substring(8, 10) + ":" + s.substring(10, 12);
                        }
                        var d = new Date();
                        var p = function (n) { return (n < 10 ? "0" : "") + n; };
                        return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
                },

                /**
                 * HTML 白名单清洗（Markdown 输出的二次防护）
                 * V14: 只保留安全标签（p/br/strong/em/code/a/ul/ol/li/blockquote/img/table/tr/th/td），
                 *      只保留白名单属性（href/target/rel/src/alt/class/loading/colspan/rowspan）
                 * @param {string} sHtml Markdown 转换后的 HTML
                 * @returns {string} 清洗后的 HTML（去除所有不在白名单内的标签和属性）
                 */
                sanitizeHtml: function (sHtml) {
                        if (!sHtml || typeof sHtml !== "string") {
                                return "";
                        }
                        // V16: 补齐 markdownToHtml 自身产出的结构标签(div/pre/button/h1-h6/thead/tbody)，
                        // 原白名单会剥掉代码块容器、复制按钮、标题与表头，残留裸文本"复制"
                        var oAllowed = {
                                p: true, br: true, strong: true, em: true, code: true,
                                a: true, ul: true, ol: true, li: true, blockquote: true, img: true,
                                table: true, thead: true, tbody: true, tr: true, th: true, td: true, span: true,
                                div: true, pre: true, button: true,
                                h1: true, h2: true, h3: true, h4: true, h5: true, h6: true
                        };
                        // 仅数据/展示属性；任何 on* 事件属性都不在白名单内
                        var oAttrs = {
                                href: 1, target: 1, rel: 1, src: 1, alt: 1, class: 1, loading: 1, colspan: 1, rowspan: 1,
                                type: 1, title: 1, "data-lang": 1, "data-act": 1
                        };
                        var aOut = [];
                        var rTag = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi;
                        var oMatch;
                        var iLast = 0;
                        while ((oMatch = rTag.exec(sHtml))) {
                                // 保留 Markdown 转换生成的文本节点（其中的 &lt; 等已被转义）。
                                aOut.push(sHtml.substring(iLast, oMatch.index));
                                iLast = rTag.lastIndex;
                                if (!(oMatch[2].toLowerCase() in oAllowed)) {
                                        continue;
                                }
                                if (oMatch[1]) {
                                        aOut.push("</" + oMatch[2] + ">");
                                } else {
                                        var sAttrs = oMatch[3];
                                        var aAttrs = [];
                                        var rAttr = /\s([a-z][a-z0-9-]*)(?:="([^"]*)"|='([^']*)'|=([^\s>]*))?/gi;
                                        var oAttr;
                                        while ((oAttr = rAttr.exec(sAttrs))) {
                                                if (oAttr[1].toLowerCase() in oAttrs) {
                                                        var sVal = oAttr[2] || oAttr[3] || oAttr[4] || "";
                                                        var sName = oAttr[1].toLowerCase();
                                                        // 只允许安全协议，拦截 javascript:/data:text 等注入。
                                                        if ((sName === "href" && !/^(https?:|mailto:)/i.test(sVal)) ||
                                                                (sName === "src" && !/^(https?:|data:image\/)/i.test(sVal))) {
                                                                continue;
                                                        }
                                                        aAttrs.push(oAttr[1] + '="' + sVal.replace(/"/g, "&quot;") + '"');
                                                }
                                        }
                                        aOut.push("<" + oMatch[2] + (aAttrs.length ? " " + aAttrs.join(" ") : "") + ">");
                                }
                        }
                        aOut.push(sHtml.substring(iLast));
                        return aOut.join("");
                },

                /* =========================================================
                 * V1.3：数据分析辅助（数值/图表格式化）
                 * 所有输出仅用于 Formatter.escapeHtml 之后的展示路径，
                 * 不产生任何 HTML 标签，无注入面
                 * ========================================================= */

                /**
                 * 安全取数：任意单元格 → 有限数字（用于图表 y 值/占比计算）
                 * @param {*} v 单元格原始值
                 * @returns {number} 非有限值返回 0
                 */
                toNumber: function (v) {
                        if (typeof v === "number") {
                                return isFinite(v) ? v : 0;
                        }
                        var n = parseFloat(String(v === null || v === undefined ? "" : v).replace(/,/g, ""));
                        return isFinite(n) ? n : 0;
                },

                /**
                 * 指标数值格式化：千分位分隔，最多保留 2 位小数（尾零去除）
                 * @param {*} v 数值或数字字符串
                 * @returns {string} 展示文本（如 12,340 / 3.5）
                 */
                formatMetricNumber: function (v) {
                        var n = this.toNumber(v);
                        var aParts = (Math.round(n * 100) / 100).toString().split(".");
                        aParts[0] = aParts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
                        return aParts.join(".");
                },

                /**
                 * 坐标轴"友好上限"：向上取整到 1/2/5×10^k（图表 y 轴刻度）
                 * @param {number} n 数据最大值（非正数返回 1）
                 * @returns {number}
                 */
                niceAxisMax: function (n) {
                        var v = this.toNumber(n);
                        if (v <= 0) {
                                return 1;
                        }
                        var p = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
                        var d = v / p;
                        var m = d <= 1 ? 1 : d <= 2 ? 2 : d <= 5 ? 5 : 10;
                        return m * p;
                }
        };

        return Formatter;
});
