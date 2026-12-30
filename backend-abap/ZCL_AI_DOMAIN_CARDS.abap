*=======================================================================
* 对象:   ZCL_AI_DOMAIN_CARDS
* 用途:   Agent 意图域知识卡(INVENTORY/DATA/GENERAL 三域)
* V1.1.1 20261006: DATA 域卡增强(部署实测反馈)
*   多维度统计改教 UNION ALL 单查询合并(run_sql 一次一条, 原[拆 4 条]口径
*     导致多轮 LLM 调用撞 180s 预算/ICM 超时, 前端表现为卡住)
*   新增第 7 条: 结果用 markdown 表格呈现(<=15 全列/>15 前 10+其余合计)
*   UNION 不在 SQL_GUARD 关键字黑名单, 7.50 支持 UNION ALL
*   ★ 重贴后核对标记: 域卡内应有 UNION ALL 合并(V1.7 起取消, 以 V1.7 标记为准)
* V1.2   20261011: 新增 CODE 域(Agent「代码分析」场景; 对话页不再读 SAP,
*   源码解读迁入 Agent): 常量 gc_dom_code + 代码分析领域卡。
*   match_domain 不变(CODE 只由会话场景显式选择, 不靠关键词猜)
*   ★ 重贴后核对标记: get_card 有 ELSEIF lv_domain = gc_dom_code 分支
* V1.3   20261028(10.28 记录 #01): CODE 域卡 —— 报错文案/字段/FORM 类问题先用
*   read_program_source 的 keyword 定位, 不从第 1 行逐段通读; 回答控制在 1500 字
*   以内(长回答会被模型输出上限截断, 导致协议失败), 问具体报错时直接答触发条件
*   与行号, 整体解读程序时才用四段结构
*   ★ 重贴后核对标记: CODE 域卡第 2 条含 keyword, 第 4 条含 1500 字
* V1.4   20261028(10.28 记录 #02: 工单分析 SQL 反复失败 / 工单号查不到): DATA 域卡
*   第 2 条明确不要写 H.KUNNR 点号; 第 3 条补 WHERE 中的 EXISTS / IN 子查询;
*   新增第 11 条(编号字段补前导零, AUFNR 12 位)、第 12 条(函数写法与不支持的通用
*   SQL, 带今天日期; 数量相除用 DIVISION 或在回答里算)、第 13 条(一对多的表不和
*   SUM 同 JOIN, 状态用 EXISTS 过滤); 表地图补 AUFK / AFRU / AFVC / JEST / TJ02T
*   ★ 重贴后核对标记: DATA 域卡含 '000000131002' 与 DATS_DAYS_BETWEEN
* V1.5   20261102(功能计划书/RFC函数执行/01 §5): CODE 域卡第 1 条加「函数模块」——
*   直接给函数名读, 返回接口 + 本体源码
*   ★ 重贴后核对标记: CODE 域卡第 1 条含「函数模块」
* V1.6   20261102(功能计划书/RFC函数执行/03 §7.4): DATA 域卡加【已登记函数】一段 ——
*   有 call_function 且现成函数能直接回答时优先调函数, 不用 SQL 重拼; 参数按说明填, 必填缺了先问
*   ★ 重贴后核对标记: DATA 域卡含【已登记函数】
* V1.7   20261109(11.8 #04: ZAI_SQL_LOG 分析): DATA 域卡 ——
*   ① 第 2 条不再推荐 UNION ALL 合并多维度(日志里 UNION 类 8 条全失败: 各段类型不一致、|| 拼接),
*     改为能用一条 GROUP BY 就一条, 否则每个维度一条 run_sql; 一定要 UNION 时各段同类型、拼接用 &&
*   ② 第 11 条补「补零后的长度必须正好等于字段长度」(日志: 10 位单号补成 16 位, 执行报不是 C(12) 的有效值)
*   ③ 新增【业务问题先找报表】段: 有 open_report 时, 已登记报表能回答的先用报表, 不用 SQL 自己拼口径
*   ★ 重贴后核对标记: DATA 域卡含「正好等于字段长度」与【业务问题先找报表】; 不再含 UNION ALL 合并
*=======================================================================
CLASS zcl_ai_domain_cards DEFINITION
  PUBLIC
  FINAL
  CREATE PUBLIC .

  PUBLIC SECTION.

    CONSTANTS: gc_dom_inventory TYPE string VALUE 'INVENTORY',
               gc_dom_data      TYPE string VALUE 'DATA',      " V1.1: 数据分析域
               gc_dom_code      TYPE string VALUE 'CODE',      " V1.2: 代码分析域(仅场景显式选择)
               gc_dom_general   TYPE string VALUE 'GENERAL'.

    CLASS-METHODS match_domain
      IMPORTING iv_question     TYPE string
      RETURNING VALUE(rv_domain) TYPE string.

    CLASS-METHODS get_card
      IMPORTING iv_domain     TYPE string
      RETURNING VALUE(rv_card) TYPE string.

ENDCLASS.

CLASS zcl_ai_domain_cards IMPLEMENTATION.

  METHOD match_domain.

    DATA(lv_up) = to_upper( iv_question ).

    " 库存意图优先(关键词更具体; 库存场景仍走专用只读工具)
    FIND REGEX '库存|在库|料号|物料号|余量|收发|收货|发料|盘点|库位|库存地点|批次库存'
      IN lv_up.
    IF sy-subrc = 0.
      rv_domain = gc_dom_inventory.
      RETURN.
    ENDIF.

    " V1.1: 数据分析意图(统计/汇总/趋势/分布/占比等, 计划 §3 领域路由)。
    " V14: 加入 分析/查询/列出 等通用词 —— DATA 域现在携带动态 SQL 工具,
    " 命中后可对任意业务表做只读取数(库存意图在上面优先拦截, 不受影响)
    FIND REGEX '统计|汇总|趋势|分布|占比|多少个|多少种|多少条|数量|排名|TOP|分组|饼图|柱状图|条形图|折线图|物料主档|MARA|分析|查询|列出|找出|有哪些|SQL'
      IN lv_up.
    IF sy-subrc = 0.
      rv_domain = gc_dom_data.
      RETURN.
    ENDIF.

    rv_domain = gc_dom_general.

  ENDMETHOD.

  METHOD get_card.

    DATA(lv_domain) = to_upper( iv_domain ).

    IF lv_domain = gc_dom_inventory.

      rv_card =
        |【库存领域知识】(当前问题命中库存意图, 以下口径必须遵守)\n| &&
        |\n| &&
        |1. 库存查询范围: 指定工厂(WERKS)+料号(MATNR)。\n| &&
        |2. 当前库存 = 查询时点的库位余额快照, 无时间维度。\n| &&
        |3. "当天"的另一层含义 = 指定过账日期的收发变动, 按过账日期统计。\n| &&
        |4. 用户问"分析当天库存"时: 必须同时查询【当前库存快照】与【当天收发】,\n| &&
        |   在报告中分别呈现并注明口径不同(快照 vs 按过账日统计), 不得表述为\n| &&
        |   期初/期末勾稽关系。\n| &&
        |5. 非限制库存(LABST)仅是库存类型之一; 报告需按库存类型(非限制/质检/\n| &&
        |   冻结/退货/在转)拆分; 收发方向看借贷标识: S=收, H=发。\n| &&
        |6. 单位(MEINS)多值时禁止跨单位加总, 必须分单位呈现。\n| &&
        |\n| &&
        |【工具使用要点】\n| &&
        |- 料号不完整/有别名时先 resolve_material 查候选(最多 10 条); 候选不唯一\n| &&
        |  必须向用户确认, 不得擅自选择物料。\n| &&
        |- get_batch_stock 仅在料号为批次管理或用户明确追问批次时调用。\n| &&
        |\n| &&
        |【库存报告自查清单(final 前逐项自答, 不通过不得收口)】\n| &&
        |1. 料号主档存在? 0 条 → 如实告知未找到, 不带数字编答案。\n| &&
        |2. MARD 0 行且主档存在 → 有效结论(该料号在此工厂无库存记录), 不是失败。\n| &&
        |3. 当天收发 0 行 → "当天无收发"是有效业务事实, 不算失败。\n| &&
        |4. 数量口径齐了吗? 只拿到非限制库存时需确认其他库存类型后再收口。\n| &&
        |5. 单位一致? 多单位分单位呈现, 禁止跨单位加总。\n| &&
        |6. 数字可溯源? 报告中每个数字都要能对应到某次工具结果。\n| &&
        |\n| &&
        |【库存报告模板(参考)】\n| &&
        |【料号 在 工厂 的库存分析】(单位: XX)\n| &&
        |◆ 当前库存合计 N(非限制 a / 质检 b / 冻结 c / 退货 d)\n| &&
        |  - 库位 1001: x ｜ 库位 1002: y\n| &&
        |◆ 当天收发(MM-DD): 收 R(移动类型), 发 I(移动类型), 净变动 ±Z\n|.

    ELSEIF lv_domain = gc_dom_data.

      " V1.1: 数据分析领域卡(《SAP数据分析能力_开发计划》§11/§9 口径)
      rv_card =
        |【数据分析领域知识】(当前问题命中数据统计意图, 以下口径必须遵守)\n| &&
        |\n| &&
        |1. 取数工具二选一: 常规统计分析可用 sap_data_analysis(查询计划,\n| &&
        |   MARA 受控取数); 目录之外的业务数据(采购/销售/生产/财务等)\n| &&
        |   用动态 SQL 工作流: search_tables(按关键词找表) →\n| &&
        |   describe_table(确认字段) → run_sql(执行单条只读 SELECT)。\n| &&
        |   写 SQL 前必须先确认表和字段真实存在, 不得编造表名/字段名。\n| &&
        |2. 同一口径的多个物料用 IN 批量查询，按物料、工厂等需要的维度 GROUP BY。\n| &&
        |   不同口径按需分别调用 run_sql，不要用 UNION ALL 硬拼。确实要 UNION 时,\n| &&
        |   各段同位置的列类型和长度必须一致, 字符串拼接用 && (不能用 \|\|)。\n| &&
        |3. 每条查询要有简短的中文名称(name), 便于用户理解与图表引用。\n| &&
        |4. 0 行结果是有效业务事实, 不是失败; 数据集错误时如实转述错误信息,\n| &&
        |   不要重试超过一次。\n| &&
        |5. 报告中的每个数字都要能对应到某个数据集的行列; count 指标是记录数,\n| &&
        |   不是数量总和, 表述时写"X 条物料"而不是"X 个数量"。\n| &&
        |6. 图表引用必须使用数据集名称与列名(原样), 数据集未返回时不要编图表。\n| &&
        |7. 结果呈现: 分组/占比类结果用 markdown 表格呈现(表头 \|列名\|列名\|,\n| &&
        |   分隔行 \|---\|---\|), 行数 <=15 全列, >15 列前 10 行+其余合计一行;\n| &&
        |   占比类同时给出百分比; 趋势类按时间升序排列。\n| &&
        |\n| &&
        |【分析报告自查清单(final 前逐项自答, 不通过不得收口)】\n| &&
        |1. 查询计划覆盖了用户问题的全部口径? (分组维度/时间范围/过滤条件)\n| &&
        |2. 数据集都返回 OK? 有 ERROR/DENIED 的数据集必须在回答中如实说明。\n| &&
        |3. 数字可溯源? 结论中的每个数字都来自数据集行。\n| &&
        |\n| &&
        |【报告模板(参考)】\n| &&
        |◆ 总量: 共 N 条物料(来源: 查询"按物料类型统计")\n| &&
        |◆ 分布: 类型 FERT 最多(占比 x%), 其次 ROH\n| &&
        |◆ 趋势: 近 X 月创建量上升/下降(来源: 查询"按创建日期趋势")\n| &&
        |\n| &&
        |【run_sql 写法规范(必须逐条遵守, 违反会被后端拒绝)】\n| &&
        |1. 只允许一条 SELECT; INTO/UP TO/PACKAGE SIZE 由系统自动添加,\n| &&
        |   语句中出现这些子句会被直接拒绝。\n| &&
        |2. 推荐统一使用以下 SAP Open SQL 写法: 表使用别名(如 VBAK AS H),\n| &&
        |   字段使用别名加波浪号(如 H~KUNNR, 不要写 H.KUNNR, 点号会被拒绝),\n| &&
        |   多表使用显式 JOIN ... ON。\n| &&
        |   JOIN 优先写 LEFT OUTER JOIN/INNER JOIN, 不要混用隐式逗号连接。\n| &&
        |3. 支持: 多表 JOIN(最多 8 张)/GROUP BY/HAVING/聚合(COUNT/SUM/AVG/\n| &&
        |   MIN/MAX)/CASE WHEN/ORDER BY/WHERE 中的 EXISTS 与 IN 子查询。\n| &&
        |   当前系统 7.50: 不支持 FROM 子查询、\n| &&
        |   不支持 WITH(CTE)和窗口函数, 不要尝试。\n| &&
        |4. SELECT 中的非聚合字段必须全部出现在 GROUP BY。聚合字段使用英文\n| &&
        |   ASCII 别名, 只用字母/数字/下划线(如 ORDER_CNT、NETWR_TOTAL),\n| &&
        |   不要使用中文别名。不要使用 SELECT *, 只取回答问题所需字段。\n| &&
        |5. ORDER BY 优先引用 SELECT 中的英文别名, 例如 ORDER BY ORDER_CNT\n| &&
        |   DESCENDING。COUNT(DISTINCT 字段) 仅在确实需要去重计数时使用。\n| &&
        |6. 字符串常量用单引号(如 WHERE MTART = 'FERT'); 日期字段是 YYYYMMDD\n| &&
        |   格式的字符串(如 ERDAT >= '20260101')。\n| &&
        |7. 大表(MSEG/BSEG/ACDOCA/MATDOC/VBFA/CDPOS)取明细必须带 WHERE 条件;\n| &&
        |   统计类问题优先 GROUP BY, 不要把几千行明细拉回来。\n| &&
        |8. 金额/数量列必须连同货币/单位列一起查询或分组, 禁止跨币种/跨单位加总。\n| &&
        |9. 按系统实际额度安排查询，返回 sql_remaining 时以该剩余次数为准。语句编译/执行报错时\n| &&
        |   按报错信息修正后重试, 同一错误不要重试超过一次。\n| &&
        |10. 表权限不足或表属于受保护表时, 如实告知用户, 不要换表绕过。\n| &&
        |11. 编号字段在库里补足前导零: describe_table 中 convexit 为 ALPHA 的字段, 值是纯数字\n| &&
        |    时按 len 左补 0, 补零后的长度必须正好等于字段长度(不能多补)。\n| &&
        |    例: 工单 AUFNR(12 位)131002 写成 '000000131002'; 采购订单 EBELN、\n| &&
        |    销售订单 VBELN、供应商 LIFNR、客户 KUNNR 是 10 位; 物料号 MATNR 以 describe_table 为准。\n| &&
        |12. 函数括号内侧留空格, 如 SUM( P~WEMNG )、COALESCE( X, 0 )。不支持 LIMIT/TOP、\n| &&
        |    CURRENT_DATE/NOW( )/sy-datum(今天是 { sy-datum }, 直接写日期常量)、DATEDIFF、\n| &&
        |    IFNULL/NVL: 日期差用 DATS_DAYS_BETWEEN( 日期1, 日期2 ), 空值用 COALESCE。\n| &&
        |    数量/金额字段不能用 / 相除: 比率(完成率、报废率等)查出分子分母后在回答里算,\n| &&
        |    必须在 SQL 里算时用 DIVISION( 分子, 分母, 2 )。\n| &&
        |13. 一对多的表(JEST 状态、AFRU 报工、RESB 组件、EKET 计划行等)不要和数量 SUM\n| &&
        |    放进同一条 JOIN, 会重复累计。按状态过滤用 EXISTS 子查询, 例如\n| &&
        |    WHERE EXISTS ( SELECT J~OBJNR FROM JEST AS J WHERE J~OBJNR = A~OBJNR\n| &&
        |    AND J~STAT = 'I0002' AND J~INACT = ' ' )(I0002 = REL, 状态码以 TJ02T 为准);\n| &&
        |    需要列出状态文字时单独再查一次。\n| &&
        |\n| &&
        |【业务问题先找报表】(工具里有 open_report 时)\n| &&
        |1. 用户问的是业务数据(工单、库存、采购、出货等), 系统说明里的已登记报表能回答的,\n| &&
        |   先用报表(get_report_parameters 看参数 → open_report 带上用户话里的值), 不要用 SQL 自己拼口径;\n| &&
        |   报表口径和权限由 SAP 程序把关, SQL 拼出来的数字可能和公司报表对不上。\n| &&
        |2. 没有合适的报表时才用 SQL, 并在回答里说明「这是直接查表的结果, 口径未与报表核对」。\n| &&
        |\n| &&
        |【已登记函数】(工具白名单里有 call_function 时)\n| &&
        |1. 工具说明里有现成函数能直接回答的, 优先调函数, 不要用 SQL 重新拼它的逻辑;\n| &&
        |   函数结果不够时再用 run_sql 补查(例如补名称、补维度)。\n| &&
        |2. 参数按说明里的编号和格式填; 带 * 的必填, 用户没给的先问, 不要猜。\n| &&
        |3. 函数报参数错误时按提示改了再调; 函数报错或中断时如实说明, 可以改用 SQL。\n| &&
        |\n| &&
        |【推荐 SQL 模板】\n| &&
        |SELECT H~KUNNR AS CUSTOMER_ID, C~NAME1 AS CUSTOMER_NAME,\n| &&
        |       COUNT( DISTINCT H~VBELN ) AS ORDER_CNT,\n| &&
        |       SUM( H~NETWR ) AS NETWR_TOTAL\n| &&
        |  FROM VBAK AS H\n| &&
        |  LEFT OUTER JOIN KNA1 AS C ON H~KUNNR = C~KUNNR\n| &&
        |  WHERE H~ERDAT >= '20260101'\n| &&
        |  GROUP BY H~KUNNR, C~NAME1\n| &&
        |  ORDER BY ORDER_CNT DESCENDING\n| &&
        |\n| &&
        |【常用业务表地图(写 SQL 前仍应 describe_table 确认字段)】\n| &&
        |- MM 采购: EKKO(采购订单头)/EKPO(行项目)/EBAN(采购申请)\n| &&
        |- MM 库存: MARA/MARC(工厂视图)/MARD(库位)/MSEG+MKPF(物料凭证)\n| &&
        |- SD 销售: VBAK(销售订单头)/VBAP(行项目)/LIKP+LIPS(交货)/VBRK+VBRP(开票)/KNA1(客户)\n| &&
        |- PP 生产: AUFK(订单主数据, OBJNR)/AFKO(订单头)/AFPO(订单项)/RESB(预留)/\n| &&
        |  AFRU(报工)/AFVC+AFVV(工序)/JEST+TJ02T(系统状态)\n| &&
        |- FI/CO: BKPF(凭证头)/BSEG(凭证行)/ACDOCA(总账行项目)/SKAT(科目文本)/CSKS(成本中心)\n|.

    ELSEIF lv_domain = gc_dom_code.

      " V1.2: 代码分析领域卡(原对话页"解释程序/代码审查"能力迁入 Agent)
      rv_card =
        |【代码分析领域知识】(当前会话是「代码分析」场景, 以下口径必须遵守)\n| &&
        |\n| &&
        |1. 用户点名程序/事务码/类/函数模块时, 先用 read_program_source 读源码(事务码\n| &&
        |   会自动解析到主程序; 函数模块直接给函数名, 返回接口 + 本体源码, 不用先找\n| &&
        |   函数组); 未点名对象时先问清楚要分析哪个对象, 不要猜。\n| &&
        |2. 用户给了报错文案、消息、字段名或 FORM 名时, 先用 read_program_source 的\n| &&
        |   keyword 搜索定位(返回命中行号和前后几行), 需要时再按 start_line 读命中处\n| &&
        |   附近; 不要从第 1 行开始逐段通读大程序。结论要引用行号。\n| &&
        |3. 涉及数据库表时可用 describe_table 读字段结构; 本场景不取表数据、不写 SQL\n| &&
        |   (需要看数据请提示用户到「数据分析」场景)。\n| &&
        |4. 回答控制在 1500 字以内, 每段代码不超过 15 行(过长会被截断导致回答失败)。\n| &&
        |   问具体报错或某段逻辑时直接答: 触发条件 → 关键代码与行号 → 业务含义 →\n| &&
        |   排查建议; 要求整体解读程序时才按 功能概述 → 主要数据结构与数据库表 →\n| &&
        |   关键业务逻辑 → 潜在问题与优化建议, 修改示例放在 abap 代码块。\n| &&
        |5. 只陈述源码里看得到的内容; 工具返回 source_hidden 时说明当前账号\n| &&
        |   不能查看源码, 只基于元信息解释用途, 禁止编造代码细节。\n| &&
        |6. 工具报错(对象不存在/非自开发对象)时如实告知, 不要凭记忆补全代码。\n|.

    ELSE.

      CLEAR rv_card.

    ENDIF.

  ENDMETHOD.

ENDCLASS.
