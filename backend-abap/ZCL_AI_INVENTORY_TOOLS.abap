CLASS zcl_ai_inventory_tools DEFINITION
  PUBLIC
  FINAL
  CREATE PUBLIC .

  PUBLIC SECTION.

    TYPES: BEGIN OF ty_step,
             tool        TYPE string,
             status      TYPE string,
             result_json TYPE string,     " 受限结构化结果(回填模型/审计)
             rows        TYPE i,          " 返回数据行数
             summary     TYPE string,     " Trace/审计摘要(脱敏口径)
             elapsed_ms  TYPE i,
           END OF ty_step.

    CLASS-METHODS execute
      IMPORTING iv_tool        TYPE string
                it_args        TYPE zcl_ai_agent_guard=>tt_kv
      RETURNING VALUE(rs_step) TYPE ty_step.

  PRIVATE SECTION.

    CONSTANTS: gc_cand_max  TYPE i VALUE 10,   " resolve_material 候选上限
               gc_loc_max   TYPE i VALUE 20,   " 库位明细行上限
               gc_batch_max TYPE i VALUE 50.   " 批次明细行上限

    CLASS-METHODS tool_resolve_material
      IMPORTING it_args        TYPE zcl_ai_agent_guard=>tt_kv
      RETURNING VALUE(rs_step) TYPE ty_step.

    CLASS-METHODS tool_stock_snapshot
      IMPORTING it_args        TYPE zcl_ai_agent_guard=>tt_kv
      RETURNING VALUE(rs_step) TYPE ty_step.

    CLASS-METHODS tool_daily_movement
      IMPORTING it_args        TYPE zcl_ai_agent_guard=>tt_kv
      RETURNING VALUE(rs_step) TYPE ty_step.

    CLASS-METHODS tool_batch_stock
      IMPORTING it_args        TYPE zcl_ai_agent_guard=>tt_kv
      RETURNING VALUE(rs_step) TYPE ty_step.

ENDCLASS.

CLASS zcl_ai_inventory_tools IMPLEMENTATION.

  METHOD execute.

    DATA lv_t1 TYPE i.
    DATA lv_t2 TYPE i.
    GET RUN TIME FIELD lv_t1.

    CASE to_lower( iv_tool ).
      WHEN 'resolve_material'.
        rs_step = tool_resolve_material( it_args ).
      WHEN 'get_stock_snapshot'.
        rs_step = tool_stock_snapshot( it_args ).
      WHEN 'get_daily_movement'.
        rs_step = tool_daily_movement( it_args ).
      WHEN 'get_batch_stock'.
        rs_step = tool_batch_stock( it_args ).
      WHEN OTHERS.
        rs_step-tool   = iv_tool.
        rs_step-status = 'ERROR'.
        rs_step-summary = |未注册的工具(不应发生, 白名单已在 GUARD 拦截): { iv_tool }|.
    ENDCASE.

    GET RUN TIME FIELD lv_t2.
    rs_step-elapsed_ms = ( lv_t2 - lv_t1 ) / 1000.

  ENDMETHOD.

  METHOD tool_resolve_material.

    TYPES: BEGIN OF ty_cand,
             matnr TYPE string,
             meins TYPE string,
             mtart TYPE string,
             matkl TYPE string,
             werks TYPE string,       " 传了工厂时给出该料号在此工厂的扩展标志
           END OF ty_cand.
    TYPES: BEGIN OF ty_res,
             found      TYPE i,
             materials  TYPE STANDARD TABLE OF ty_cand WITH DEFAULT KEY,
             note       TYPE string,
           END OF ty_res.

    DATA ls_res TYPE ty_res.

    rs_step-tool = 'resolve_material'.

    DATA(lv_hint) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'material_hint' ).
    DATA(lv_plant) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'plant' ).
    CONDENSE: lv_hint, lv_plant.
    TRANSLATE lv_hint TO UPPER CASE.
    TRANSLATE lv_plant TO UPPER CASE.

    REPLACE ALL OCCURRENCES OF REGEX '[^A-Z0-9*_.-]' IN lv_hint WITH ``.
    IF lv_hint IS INITIAL.
      rs_step-status   = 'ERROR'.
      rs_step-summary  = 'material_hint 清洗后为空, 拒绝检索'.
      RETURN.
    ENDIF.

    IF lv_plant IS NOT INITIAL
       AND zcl_ai_agent_guard=>check_plant_auth( lv_plant ) <> abap_true.
      rs_step-status  = 'DENIED'.
      rs_step-summary = |权限拒绝: 工厂 { lv_plant }（物料查看）|.
      rs_step-result_json = |\{ "status": "DENIED", | &&
                            |"note": "你没有工厂 { lv_plant } 的查询权限, 请向用户说明无法查询该工厂" \}|.
      RETURN.
    ENDIF.

    REPLACE ALL OCCURRENCES OF '*' IN lv_hint WITH '%'.
    IF lv_hint NA '%'.
      IF lv_hint CO '0123456789'.
        WHILE strlen( lv_hint ) < 18.
          lv_hint = |0{ lv_hint }|.
        ENDWHILE.
      ENDIF.
      lv_hint = lv_hint && '%'.
    ENDIF.

    TRY.
        IF lv_plant IS NOT INITIAL.
          SELECT a~matnr, a~meins, a~mtart, a~matkl
            FROM mara AS a INNER JOIN marc AS c
              ON c~matnr = a~matnr
            WHERE a~matnr LIKE @lv_hint
              AND c~werks = @lv_plant
            ORDER BY a~matnr
            INTO TABLE @DATA(lt_mara)
            UP TO @gc_cand_max ROWS.
        ELSE.
          SELECT matnr, meins, mtart, matkl
            FROM mara
            WHERE matnr LIKE @lv_hint
            ORDER BY matnr
            INTO TABLE @lt_mara
            UP TO @gc_cand_max ROWS.
        ENDIF.
      CATCH cx_root INTO DATA(lx_root).
        rs_step-status  = 'ERROR'.
        rs_step-summary = |MARA 读取失败: { lx_root->get_text( ) }|.
        RETURN.
    ENDTRY.

    LOOP AT lt_mara INTO DATA(ls_mara).
      APPEND VALUE #( matnr = ls_mara-matnr
                      meins = ls_mara-meins
                      mtart = ls_mara-mtart
                      matkl = ls_mara-matkl
                      werks = lv_plant ) TO ls_res-materials.
    ENDLOOP.
    ls_res-found = lines( ls_res-materials ).

    IF ls_res-found = 0.
      ls_res-note = '未找到匹配料号(0 条)。主档不存在时不得编造库存或收发数据, 请如实告知用户。'.
    ELSEIF ls_res-found = 1.
      READ TABLE ls_res-materials INTO DATA(ls_one) INDEX 1.
      ls_res-note = |唯一候选 { ls_one-matnr }, 可直接用于后续工具调用。|.
    ELSE.
      ls_res-note = |命中 { ls_res-found } 个候选, 候选不唯一时必须请用户确认后再继续。|.
    ENDIF.

    rs_step-status      = 'OK'.
    rs_step-rows        = ls_res-found.
    rs_step-result_json = /ui2/cl_json=>serialize(
                            data        = ls_res
                            compress    = abap_true
                            pretty_name = /ui2/cl_json=>pretty_mode-camel_case ).
    rs_step-summary     = |MARA 前缀 { lv_hint } 命中 { ls_res-found } 条| &&
                          COND #( WHEN lv_plant IS NOT INITIAL
                                  THEN |(工厂 { lv_plant })| ELSE `` ).

  ENDMETHOD.

  METHOD tool_stock_snapshot.

    TYPES: BEGIN OF ty_loc,
             lgort TYPE mard-lgort,
             labst TYPE mard-labst,              " 非限制
             insme TYPE mard-insme,              " 质检
             einme TYPE mard-einme,              " 限制使用
             speme TYPE mard-speme,              " 冻结/冻结库存
             retme TYPE mard-retme,              " 退货
             umlme TYPE mard-umlme,              " 在转
           END OF ty_loc.
    TYPES: BEGIN OF ty_item,
             material      TYPE string,
             record_status TYPE string,
             unit          TYPE string,
             location_rows TYPE i,
             labst         TYPE mard-labst,
             insme         TYPE mard-insme,
             einme         TYPE mard-einme,
             speme         TYPE mard-speme,
             retme         TYPE mard-retme,
             umlme         TYPE mard-umlme,
             note          TYPE string,
           END OF ty_item.
    TYPES: BEGIN OF ty_res,
             plant         TYPE string,
             lgort         TYPE string,
             scope         TYPE string,           " LOCATION / PLANT / AUTHORIZED_LOCATIONS
             coverage      TYPE string,           " SINGLE_LOCATION / ALL_LOCATIONS / PARTIAL_AUTHORIZED
             queried_at    TYPE string,           " 实际查询时点 YYYY-MM-DD HH:MM:SS
             record_status TYPE string,           " FOUND / NO_MATERIAL / NOT_IN_PLANT / NO_LOCATION_STOCK / ZERO_STOCK / DENIED / ERROR
             material      TYPE string,
             unit          TYPE string,
             material_type TYPE string,
             batch_managed TYPE string,           " X = 批次管理(MARC.XCHPF)
             totals        TYPE ty_loc,           " 按库存类型合计(同单位, 不混加不同库存状态)
             locations     TYPE STANDARD TABLE OF ty_loc WITH DEFAULT KEY,
             location_rows TYPE i,                " 实际库存地点总数(在授权范围内)
             detail_rows   TYPE i,                " 本次返回的库存地点明细数
             truncated     TYPE string,
             batch_items   TYPE STANDARD TABLE OF ty_item WITH DEFAULT KEY,
             note          TYPE string,
           END OF ty_res.

    DATA: ls_res          TYPE ty_res,
          ls_tot          TYPE ty_loc,
          lv_partial_auth TYPE abap_bool,
          lv_queried_at   TYPE string.

    rs_step-tool = 'get_stock_snapshot'.
    lv_queried_at = |{ sy-datum DATE = ISO } { sy-uzeit TIME = ISO }|.

    DATA(lv_plant) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'plant' ).
    DATA(lv_matnr) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'material' ).
    DATA(lv_lgort) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'lgort' ).
    DATA(lv_mats)  = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'materials' ).
    CONDENSE lv_lgort.
    TRANSLATE lv_lgort TO UPPER CASE.

    ls_res-plant      = lv_plant.
    ls_res-lgort      = lv_lgort.
    ls_res-material   = lv_matnr.
    ls_res-queried_at = lv_queried_at.

    " ---- 权限校验: 指定库位走具体 LGORT 校验; 未指定库位区分全厂权限与部分库位权限 ----
    IF lv_lgort IS NOT INITIAL.
      ls_res-scope    = 'LOCATION'.
      ls_res-coverage = 'SINGLE_LOCATION'.
      IF zcl_ai_agent_guard=>check_lgort_auth( iv_plant = lv_plant iv_lgort = lv_lgort ) <> abap_true.
        rs_step-status        = 'DENIED'.
        ls_res-record_status  = 'DENIED'.
        rs_step-summary       = |权限拒绝: 工厂 { lv_plant } 库位 { lv_lgort }(M_MSEG_LGO)|.
        rs_step-result_json   = |\{"status":"DENIED","recordStatus":"DENIED","scope":"LOCATION",| &&
                                |"plant":"{ lv_plant }","lgort":"{ lv_lgort }","queriedAt":"{ lv_queried_at }",| &&
                                |"note":"你没有工厂 { lv_plant } 库位 { lv_lgort } 的查询权限, 请向用户说明无法查询该库位"\}|.
        RETURN.
      ENDIF.
    ELSE.
      IF zcl_ai_agent_guard=>check_plant_wide_auth( lv_plant ) = abap_true.
        ls_res-scope    = 'PLANT'.
        ls_res-coverage = 'ALL_LOCATIONS'.
      ELSEIF zcl_ai_agent_guard=>has_location_auth( lv_plant ) = abap_true.
        lv_partial_auth = abap_true.
        ls_res-scope    = 'AUTHORIZED_LOCATIONS'.
        ls_res-coverage = 'PARTIAL_AUTHORIZED'.
      ELSE.
        rs_step-status        = 'DENIED'.
        ls_res-record_status  = 'DENIED'.
        rs_step-summary       = |权限拒绝: 工厂 { lv_plant }(M_MSEG_LGO)|.
        rs_step-result_json   = |\{"status":"DENIED","recordStatus":"DENIED","scope":"PLANT",| &&
                                |"plant":"{ lv_plant }","queriedAt":"{ lv_queried_at }",| &&
                                |"note":"你没有工厂 { lv_plant } 的查询权限, 请向用户说明无法查询该工厂"\}|.
        RETURN.
      ENDIF.
    ENDIF.

    " ---- 可选多料号批量取数(materials 非空时逐项核对 MARA/MARC/MARD, 逐项标记缺失) ----
    IF lv_mats IS NOT INITIAL.
      DATA lt_mat_raw TYPE STANDARD TABLE OF string WITH DEFAULT KEY.
      DATA lt_mat_list TYPE STANDARD TABLE OF string WITH DEFAULT KEY.
      DATA(lv_mats_norm) = to_upper( lv_mats ).
      REPLACE ALL OCCURRENCES OF ';' IN lv_mats_norm WITH ','.
      REPLACE ALL OCCURRENCES OF '|' IN lv_mats_norm WITH ','.
      SPLIT lv_mats_norm AT ',' INTO TABLE lt_mat_raw.
      IF lv_matnr IS NOT INITIAL.
        APPEND lv_matnr TO lt_mat_list.
      ENDIF.
      LOOP AT lt_mat_raw INTO DATA(lv_mi).
        CONDENSE lv_mi NO-GAPS.
        IF lv_mi IS INITIAL OR strlen( lv_mi ) > 18 OR lv_mi CN 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.,'.
          CONTINUE.
        ENDIF.
        IF lv_mi CO '0123456789'.
          WHILE strlen( lv_mi ) < 18.
            lv_mi = |0{ lv_mi }|.
          ENDWHILE.
        ENDIF.
        IF NOT line_exists( lt_mat_list[ table_line = lv_mi ] ) AND lines( lt_mat_list ) < 20.
          APPEND lv_mi TO lt_mat_list.
        ENDIF.
      ENDLOOP.
      LOOP AT lt_mat_list INTO DATA(lv_bm).
        DATA ls_bi TYPE ty_item.
        CLEAR ls_bi.
        ls_bi-material = lv_bm.
        SELECT SINGLE matnr, meins FROM mara WHERE matnr = @lv_bm INTO @DATA(ls_bmara).
        IF sy-subrc <> 0.
          ls_bi-record_status = 'NO_MATERIAL'.
          ls_bi-note = '物料主档不存在(MARA 无记录)'.
          APPEND ls_bi TO ls_res-batch_items.
          CONTINUE.
        ENDIF.
        ls_bi-unit = ls_bmara-meins.
        SELECT SINGLE matnr FROM marc WHERE matnr = @lv_bm AND werks = @lv_plant INTO @DATA(lv_bmarc).
        IF sy-subrc <> 0.
          ls_bi-record_status = 'NOT_IN_PLANT'.
          ls_bi-note = |未扩展至工厂 { lv_plant }(MARC 无记录)|.
          APPEND ls_bi TO ls_res-batch_items.
          CONTINUE.
        ENDIF.
        DATA lt_bmard TYPE STANDARD TABLE OF ty_loc WITH DEFAULT KEY.
        CLEAR lt_bmard.
        IF lv_lgort IS NOT INITIAL.
          SELECT lgort, labst, insme, einme, speme, retme, umlme
            FROM mard WHERE matnr = @lv_bm AND werks = @lv_plant AND lgort = @lv_lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_bmard.
        ELSE.
          SELECT lgort, labst, insme, einme, speme, retme, umlme
            FROM mard WHERE matnr = @lv_bm AND werks = @lv_plant
            INTO CORRESPONDING FIELDS OF TABLE @lt_bmard.
        ENDIF.
        IF lv_partial_auth = abap_true.
          DELETE lt_bmard WHERE lgort IS INITIAL.
          LOOP AT lt_bmard INTO DATA(ls_bchk).
            IF zcl_ai_agent_guard=>check_lgort_auth( iv_plant = lv_plant iv_lgort = CONV string( ls_bchk-lgort ) ) = abap_false.
              DELETE lt_bmard.
            ENDIF.
          ENDLOOP.
        ENDIF.
        ls_bi-location_rows = lines( lt_bmard ).
        IF ls_bi-location_rows = 0.
          ls_bi-record_status = 'NO_LOCATION_STOCK'.
          ls_bi-note = COND #( WHEN lv_lgort IS NOT INITIAL
                               THEN |工厂 { lv_plant } 库位 { lv_lgort } 无 MARD 库存记录|
                               ELSE |工厂 { lv_plant } 授权范围内无 MARD 库存记录| ).
        ELSE.
          LOOP AT lt_bmard INTO DATA(ls_br).
            ls_bi-labst = ls_bi-labst + ls_br-labst.
            ls_bi-insme = ls_bi-insme + ls_br-insme.
            ls_bi-einme = ls_bi-einme + ls_br-einme.
            ls_bi-speme = ls_bi-speme + ls_br-speme.
            ls_bi-retme = ls_bi-retme + ls_br-retme.
            ls_bi-umlme = ls_bi-umlme + ls_br-umlme.
          ENDLOOP.
          IF ls_bi-labst = 0 AND ls_bi-insme = 0 AND ls_bi-einme = 0
             AND ls_bi-speme = 0 AND ls_bi-retme = 0 AND ls_bi-umlme = 0.
            ls_bi-record_status = 'ZERO_STOCK'.
            ls_bi-note = '有库存记录, 各项数量均为真实零值 0'.
          ELSE.
            ls_bi-record_status = 'FOUND'.
            ls_bi-note = '非限制/质检/冻结等库存状态分列, 未经业务确认不得相加'.
          ENDIF.
        ENDIF.
        APPEND ls_bi TO ls_res-batch_items.
      ENDLOOP.
    ENDIF.

    SELECT SINGLE matnr, meins, mtart
      FROM mara WHERE matnr = @lv_matnr
      INTO @DATA(ls_mara).
    IF sy-subrc <> 0.
      rs_step-status        = 'OK'.
      rs_step-rows          = 0.
      ls_res-record_status  = 'NO_MATERIAL'.
      ls_res-note           = |料号 { lv_matnr } 主档不存在(MARA 0 条, 不得显示 0 库存)。请如实告知用户, 不要编造库存数字。|.
      rs_step-result_json   = /ui2/cl_json=>serialize(
                                data        = ls_res
                                compress    = abap_true
                                pretty_name = /ui2/cl_json=>pretty_mode-camel_case ).
      rs_step-summary       = |MARA 主档不存在: { lv_matnr }|.
      RETURN.
    ENDIF.
    ls_res-unit          = ls_mara-meins.
    ls_res-material_type = ls_mara-mtart.

    SELECT SINGLE xchpf FROM marc
      WHERE matnr = @lv_matnr AND werks = @lv_plant
      INTO @DATA(lv_xchpf).
    IF sy-subrc <> 0.
      rs_step-status        = 'OK'.
      rs_step-rows          = 0.
      ls_res-record_status  = 'NOT_IN_PLANT'.
      ls_res-note           = |料号 { lv_matnr } 存在于 MARA, 但未扩展至工厂 { lv_plant }(MARC 无记录, 不是 0 库存)。请如实告知用户。|.
      rs_step-result_json   = /ui2/cl_json=>serialize(
                                data        = ls_res
                                compress    = abap_true
                                pretty_name = /ui2/cl_json=>pretty_mode-camel_case ).
      rs_step-summary       = |MARC 未扩展至工厂 { lv_plant }: { lv_matnr }|.
      RETURN.
    ENDIF.
    ls_res-batch_managed = COND #( WHEN lv_xchpf = abap_true THEN 'X' ELSE '' ).

    DATA: lv_location_total TYPE i,
          lt_mard           TYPE STANDARD TABLE OF ty_loc WITH DEFAULT KEY,
          lt_mard_all       TYPE STANDARD TABLE OF ty_loc WITH DEFAULT KEY.

    TRY.
        IF lv_lgort IS NOT INITIAL.
          SELECT SUM( labst ) AS labst,
                 SUM( insme ) AS insme,
                 SUM( einme ) AS einme,
                 SUM( speme ) AS speme,
                 SUM( retme ) AS retme,
                 SUM( umlme ) AS umlme
            FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant AND lgort = @lv_lgort
            INTO CORRESPONDING FIELDS OF @ls_tot.
          SELECT COUNT( * ) FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant AND lgort = @lv_lgort
            INTO @lv_location_total.
          SELECT lgort, labst, insme, einme, speme, retme, umlme
            FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant AND lgort = @lv_lgort
            ORDER BY lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_mard
            UP TO @gc_loc_max ROWS.
        ELSEIF lv_partial_auth = abap_true.
          " 仅有部分库位权限: 读取后逐库位核权, 仅统计已授权库位, 绝不伪称全厂数
          SELECT lgort, labst, insme, einme, speme, retme, umlme
            FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            ORDER BY lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_mard_all.
          LOOP AT lt_mard_all INTO DATA(ls_ma).
            IF zcl_ai_agent_guard=>check_lgort_auth( iv_plant = lv_plant iv_lgort = CONV string( ls_ma-lgort ) ) = abap_true.
              lv_location_total = lv_location_total + 1.
              ls_tot-labst = ls_tot-labst + ls_ma-labst.
              ls_tot-insme = ls_tot-insme + ls_ma-insme.
              ls_tot-einme = ls_tot-einme + ls_ma-einme.
              ls_tot-speme = ls_tot-speme + ls_ma-speme.
              ls_tot-retme = ls_tot-retme + ls_ma-retme.
              ls_tot-umlme = ls_tot-umlme + ls_ma-umlme.
              IF lines( lt_mard ) < gc_loc_max.
                APPEND ls_ma TO lt_mard.
              ENDIF.
            ENDIF.
          ENDLOOP.
        ELSE.
          SELECT SUM( labst ) AS labst,
                 SUM( insme ) AS insme,
                 SUM( einme ) AS einme,
                 SUM( speme ) AS speme,
                 SUM( retme ) AS retme,
                 SUM( umlme ) AS umlme
            FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            INTO CORRESPONDING FIELDS OF @ls_tot.
          SELECT COUNT( * ) FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            INTO @lv_location_total.
          SELECT lgort, labst, insme, einme, speme, retme, umlme
            FROM mard
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            ORDER BY lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_mard
            UP TO @gc_loc_max ROWS.
        ENDIF.
      CATCH cx_root INTO DATA(lx_root).
        rs_step-status        = 'ERROR'.
        ls_res-record_status  = 'ERROR'.
        rs_step-summary       = |MARD 读取失败: { lx_root->get_text( ) }|.
        rs_step-result_json   = |\{"status":"ERROR","recordStatus":"ERROR","scope":"{ ls_res-scope }",| &&
                                |"plant":"{ lv_plant }","lgort":"{ lv_lgort }","queriedAt":"{ lv_queried_at }",| &&
                                |"note":"MARD 库存读取失败, 未获取到可核实库存数字"\}|.
        RETURN.
    ENDTRY.

    LOOP AT lt_mard INTO DATA(ls_mard).
      APPEND VALUE #( lgort = ls_mard-lgort
                      labst = ls_mard-labst
                      insme = ls_mard-insme
                      einme = ls_mard-einme
                      speme = ls_mard-speme
                      retme = ls_mard-retme
                      umlme = ls_mard-umlme ) TO ls_res-locations.
    ENDLOOP.
    ls_res-totals        = ls_tot.
    ls_res-location_rows = lv_location_total.
    ls_res-detail_rows   = lines( lt_mard ).
    ls_res-truncated     = COND #( WHEN lv_location_total > gc_loc_max THEN 'X' ELSE '' ).

    IF ls_res-location_rows = 0.
      ls_res-record_status = 'NO_LOCATION_STOCK'.
      IF lv_lgort IS NOT INITIAL.
        ls_res-note = |料号 { lv_matnr } 在工厂 { lv_plant } 库位 { lv_lgort } 的 MARD 无库存记录(仅限该库位, 不代表全厂; 有效业务结论, 非真实零值记录)。| &&
                      |若为批次管理料号, 可调用 get_batch_stock 复核。|.
      ELSEIF lv_partial_auth = abap_true.
        ls_res-note = |料号 { lv_matnr } 在工厂 { lv_plant } 当前账号有权限的库位中无 MARD 库存记录(不代表全厂无库存)。|.
      ELSE.
        ls_res-note = |料号 { lv_matnr } 在工厂 { lv_plant } 的 MARD 无库存记录(有效业务结论, 不是查询失败, 也不等同于存在零库存记录)。| &&
                      |若为批次管理料号, 批次库存可能在 MCHB, 可调用 get_batch_stock 复核。|.
      ENDIF.
    ELSE.
      IF ls_tot-labst = 0 AND ls_tot-insme = 0 AND ls_tot-einme = 0
         AND ls_tot-speme = 0 AND ls_tot-retme = 0 AND ls_tot-umlme = 0.
        ls_res-record_status = 'ZERO_STOCK'.
      ELSE.
        ls_res-record_status = 'FOUND'.
      ENDIF.
      IF lv_lgort IS NOT INITIAL.
        ls_res-note = |库存为查询时点({ lv_queried_at })快照, 仅覆盖工厂 { lv_plant } 库位 { lv_lgort }(不含其他库位); | &&
                      |非限制(LABST)/质检(INSME)/冻结(SPEME)等分状态列出, 未经业务确认不得相加。|.
      ELSEIF lv_partial_auth = abap_true.
        ls_res-note = |库存为查询时点({ lv_queried_at })快照, 仅覆盖当前账号已授权的 { lv_location_total } 个库位(不代表全厂合计); | &&
                      |非限制(LABST)/质检(INSME)/冻结(SPEME)等分状态列出, 未经业务确认不得相加。|.
      ELSE.
        ls_res-note = |库存为查询时点({ lv_queried_at })快照, totals 覆盖工厂 { lv_plant } 全部库存地点; | &&
                      |非限制(LABST)/质检(INSME)/冻结(SPEME)等分状态列出, 未经业务确认不得相加。|.
      ENDIF.
      IF ls_res-record_status = 'ZERO_STOCK'.
        ls_res-note = |{ ls_res-note } 当前存在 MARD 记录且各项数量均为真实零值 0。|.
      ENDIF.
      IF ls_res-truncated = 'X'.
        ls_res-note = |{ ls_res-note } 库位明细仅返回前 { gc_loc_max } 条, 共 { lv_location_total } 个库存地点。|.
      ENDIF.
    ENDIF.

    rs_step-status      = 'OK'.
    rs_step-rows        = ls_res-location_rows.
    rs_step-result_json = /ui2/cl_json=>serialize(
                            data        = ls_res
                            compress    = abap_true
                            pretty_name = /ui2/cl_json=>pretty_mode-camel_case ).
    rs_step-summary     = COND string(
      WHEN lv_lgort IS NOT INITIAL
      THEN |MARD { lv_plant }/{ lv_lgort }/{ lv_matnr }: { ls_res-record_status }, 非限制 { ls_tot-labst } { ls_mara-meins }|
      ELSE |MARD { lv_plant }/{ lv_matnr }: { ls_res-location_rows } 个库位({ ls_res-scope }), 非限制 { ls_tot-labst } { ls_mara-meins }| ).

  ENDMETHOD.

  METHOD tool_daily_movement.

    TYPES: BEGIN OF ty_move,
             bwart     TYPE mseg-bwart,           " 移动类型
             direction TYPE string,               " 借(S) / 贷(H)，收发口径由业务移动类型确认
             meins     TYPE mseg-meins,
             qty       TYPE mseg-menge,
           END OF ty_move.
    TYPES: BEGIN OF ty_res,
             plant        TYPE string,
             lgort        TYPE string,
             scope        TYPE string,
             queried_at   TYPE string,
             material     TYPE string,
             posting_date TYPE string,
             movements    TYPE STANDARD TABLE OF ty_move WITH DEFAULT KEY,
             note         TYPE string,
           END OF ty_res.

    DATA ls_res TYPE ty_res.
    DATA lv_queried_at TYPE string.

    rs_step-tool = 'get_daily_movement'.
    lv_queried_at = |{ sy-datum DATE = ISO } { sy-uzeit TIME = ISO }|.

    DATA(lv_plant) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'plant' ).
    DATA(lv_matnr) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'material' ).
    DATA(lv_budat) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'posting_date' ).
    DATA(lv_lgort) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'lgort' ).
    CONDENSE lv_lgort.
    TRANSLATE lv_lgort TO UPPER CASE.

    IF lv_lgort IS NOT INITIAL.
      IF zcl_ai_agent_guard=>check_lgort_auth( iv_plant = lv_plant iv_lgort = lv_lgort ) <> abap_true.
        rs_step-status  = 'DENIED'.
        rs_step-summary = |权限拒绝: 工厂 { lv_plant } 库位 { lv_lgort }(M_MSEG_LGO)|.
        rs_step-result_json = |\{"status":"DENIED","scope":"LOCATION","plant":"{ lv_plant }","lgort":"{ lv_lgort }",| &&
                              |"note":"你没有工厂 { lv_plant } 库位 { lv_lgort } 的收发查询权限"\}|.
        RETURN.
      ENDIF.
    ELSEIF zcl_ai_agent_guard=>check_plant_wide_auth( lv_plant ) <> abap_true.
      rs_step-status  = 'DENIED'.
      rs_step-summary = |权限拒绝: 工厂 { lv_plant } 全厂收发(请指定已授权库位或申请工厂权限)|.
      rs_step-result_json = |\{"status":"DENIED","scope":"PLANT","plant":"{ lv_plant }",| &&
                            |"note":"你没有工厂 { lv_plant } 全厂收发查询权限; 若仅拥有特定库位权限, 请指定 lgort 后重查"\}|.
      RETURN.
    ENDIF.

    IF lv_budat IS INITIAL.
      lv_budat = |{ sy-datum }|.
    ENDIF.
    IF strlen( lv_budat ) <> 8 OR lv_budat CN '0123456789'.
      rs_step-status  = 'ERROR'.
      rs_step-summary = |posting_date 日期值不合法: { lv_budat }|.
      RETURN.
    ENDIF.
    DATA(lv_date) = CONV d( lv_budat ).
    CALL FUNCTION 'DATE_CHECK_PLAUSIBILITY'
      EXPORTING date                       = lv_date
      EXCEPTIONS plausibility_check_failed = 1
                 OTHERS                     = 2.
    IF sy-subrc <> 0.
      rs_step-status  = 'ERROR'.
      rs_step-summary = |posting_date 不是有效日期: { lv_budat }|.
      RETURN.
    ENDIF.

    ls_res-plant        = lv_plant.
    ls_res-lgort        = lv_lgort.
    ls_res-scope        = COND #( WHEN lv_lgort IS NOT INITIAL THEN 'LOCATION' ELSE 'PLANT' ).
    ls_res-queried_at   = lv_queried_at.
    ls_res-material     = lv_matnr.
    ls_res-posting_date = lv_budat.

    TYPES: BEGIN OF lty_sum,
             bwart TYPE mseg-bwart,
             shkzg TYPE mseg-shkzg,
             meins TYPE mseg-meins,
             qty   TYPE mseg-menge,
           END OF lty_sum.
    DATA lt_sum TYPE STANDARD TABLE OF lty_sum WITH DEFAULT KEY.

    TRY.
        IF lv_lgort IS NOT INITIAL.
          SELECT bwart, shkzg, meins, SUM( menge ) AS qty
            FROM mseg
            WHERE budat_mkpf = @lv_date
              AND werks      = @lv_plant
              AND matnr      = @lv_matnr
              AND lgort      = @lv_lgort
            GROUP BY bwart, shkzg, meins
            ORDER BY bwart
            INTO TABLE @lt_sum.
        ELSE.
          SELECT bwart, shkzg, meins, SUM( menge ) AS qty
            FROM mseg
            WHERE budat_mkpf = @lv_date
              AND werks      = @lv_plant
              AND matnr      = @lv_matnr
            GROUP BY bwart, shkzg, meins
            ORDER BY bwart
            INTO TABLE @lt_sum.
        ENDIF.
      CATCH cx_root INTO DATA(lx_root).
        rs_step-status  = 'ERROR'.
        rs_step-summary = |MSEG 读取失败: { lx_root->get_text( ) }(S/4 需按 P0-2 验证 MSEG/MATDOC)|.
        RETURN.
    ENDTRY.

    LOOP AT lt_sum INTO DATA(ls_sum).
      APPEND VALUE #( bwart     = ls_sum-bwart
                      direction = CONV #( COND string( WHEN ls_sum-shkzg = 'S' THEN 'S-借'
                                                       WHEN ls_sum-shkzg = 'H' THEN 'H-贷'
                                                       ELSE ls_sum-shkzg ) )
                      meins     = ls_sum-meins
                      qty       = ls_sum-qty ) TO ls_res-movements.
    ENDLOOP.

    DATA(lv_scope_txt) = COND string( WHEN lv_lgort IS NOT INITIAL
                                      THEN |工厂 { lv_plant } 库位 { lv_lgort }|
                                      ELSE |工厂 { lv_plant }(全厂范围, 未限定库位)| ).
    IF lines( lt_sum ) = 0.
      ls_res-note = |{ lv_scope_txt } 过账日 { lv_budat } 无收发记录 —— 这是有效业务事实(当天无收发), 不是查询失败。|.
    ELSE.
      ls_res-note = |范围: { lv_scope_txt }。数量按 移动类型/方向/单位 分组; MEINS 多值时禁止跨单位加总, 报告须分单位呈现。|.
    ENDIF.

    rs_step-status      = 'OK'.
    rs_step-rows        = lines( lt_sum ).
    rs_step-result_json = /ui2/cl_json=>serialize(
                            data        = ls_res
                            compress    = abap_true
                            pretty_name = /ui2/cl_json=>pretty_mode-camel_case ).
    rs_step-summary     = |MSEG { lv_plant }{ COND string( WHEN lv_lgort IS NOT INITIAL THEN |/{ lv_lgort }| ) }/{ lv_matnr } { lv_budat }: { rs_step-rows } 组收发|.

  ENDMETHOD.

  METHOD tool_batch_stock.

    TYPES: BEGIN OF ty_batch,
             charg TYPE mchb-charg,
             lgort TYPE mchb-lgort,
             clabs TYPE mchb-clabs,               " 非限制
             cinsm TYPE mchb-cinsm,               " 质检
             cspem TYPE mchb-cspem,               " 冻结
           END OF ty_batch.
    TYPES: BEGIN OF ty_btot,
             clabs TYPE mchb-clabs,
             cinsm TYPE mchb-cinsm,
             cspem TYPE mchb-cspem,
           END OF ty_btot.
    TYPES: BEGIN OF ty_res,
             plant       TYPE string,
             lgort       TYPE string,
             scope       TYPE string,
             coverage    TYPE string,
             queried_at  TYPE string,
             material    TYPE string,
             unit        TYPE string,
             totals      TYPE ty_btot,
             total_rows  TYPE i,
             detail_rows TYPE i,
             has_more    TYPE abap_bool,
             truncated   TYPE string,
             batches     TYPE STANDARD TABLE OF ty_batch WITH DEFAULT KEY,
             note        TYPE string,
           END OF ty_res.

    DATA: ls_res          TYPE ty_res,
          ls_tot          TYPE ty_btot,
          lv_total_rows   TYPE i,
          lv_partial_auth TYPE abap_bool,
          lv_queried_at   TYPE string,
          lv_fetch_max    TYPE i,
          lt_mchb         TYPE STANDARD TABLE OF ty_batch WITH DEFAULT KEY,
          lt_mchb_all     TYPE STANDARD TABLE OF ty_batch WITH DEFAULT KEY.

    rs_step-tool  = 'get_batch_stock'.
    lv_queried_at = |{ sy-datum DATE = ISO } { sy-uzeit TIME = ISO }|.
    lv_fetch_max  = gc_batch_max + 1.

    DATA(lv_plant) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'plant' ).
    DATA(lv_matnr) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'material' ).
    DATA(lv_lgort) = zcl_ai_agent_guard=>kv_get( it_kv = it_args iv_name = 'lgort' ).
    CONDENSE lv_lgort.
    TRANSLATE lv_lgort TO UPPER CASE.

    IF lv_lgort IS NOT INITIAL.
      ls_res-scope    = 'LOCATION'.
      ls_res-coverage = 'SINGLE_LOCATION'.
      IF zcl_ai_agent_guard=>check_lgort_auth( iv_plant = lv_plant iv_lgort = lv_lgort ) <> abap_true.
        rs_step-status  = 'DENIED'.
        rs_step-summary = |权限拒绝: 工厂 { lv_plant } 库位 { lv_lgort }(M_MSEG_LGO)|.
        rs_step-result_json = |\{"status":"DENIED","scope":"LOCATION","plant":"{ lv_plant }","lgort":"{ lv_lgort }",| &&
                              |"note":"你没有工厂 { lv_plant } 库位 { lv_lgort } 的批次库存查询权限"\}|.
        RETURN.
      ENDIF.
    ELSEIF zcl_ai_agent_guard=>check_plant_wide_auth( lv_plant ) = abap_true.
      ls_res-scope    = 'PLANT'.
      ls_res-coverage = 'ALL_LOCATIONS'.
    ELSEIF zcl_ai_agent_guard=>has_location_auth( lv_plant ) = abap_true.
      lv_partial_auth = abap_true.
      ls_res-scope    = 'AUTHORIZED_LOCATIONS'.
      ls_res-coverage = 'PARTIAL_AUTHORIZED'.
    ELSE.
      rs_step-status  = 'DENIED'.
      rs_step-summary = |权限拒绝: 工厂 { lv_plant }(M_MSEG_LGO)|.
      rs_step-result_json = |\{"status":"DENIED","scope":"PLANT","plant":"{ lv_plant }",| &&
                            |"note":"你没有工厂 { lv_plant } 的查询权限, 请向用户说明无法查询该工厂"\}|.
      RETURN.
    ENDIF.

    ls_res-plant      = lv_plant.
    ls_res-lgort      = lv_lgort.
    ls_res-queried_at = lv_queried_at.
    ls_res-material   = lv_matnr.

    SELECT SINGLE meins FROM mara
      WHERE matnr = @lv_matnr INTO @DATA(lv_meins).
    ls_res-unit = lv_meins.

    TRY.
        IF lv_lgort IS NOT INITIAL.
          SELECT SUM( clabs ) AS clabs, SUM( cinsm ) AS cinsm, SUM( cspem ) AS cspem
            FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant AND lgort = @lv_lgort
            INTO CORRESPONDING FIELDS OF @ls_tot.
          SELECT COUNT( * ) FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant AND lgort = @lv_lgort
            INTO @lv_total_rows.
          SELECT charg, lgort, clabs, cinsm, cspem
            FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant AND lgort = @lv_lgort
            ORDER BY charg, lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_mchb
            UP TO @lv_fetch_max ROWS.
        ELSEIF lv_partial_auth = abap_true.
          SELECT charg, lgort, clabs, cinsm, cspem
            FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            ORDER BY charg, lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_mchb_all.
          LOOP AT lt_mchb_all INTO DATA(ls_ba).
            IF zcl_ai_agent_guard=>check_lgort_auth( iv_plant = lv_plant iv_lgort = CONV string( ls_ba-lgort ) ) = abap_true.
              lv_total_rows = lv_total_rows + 1.
              ls_tot-clabs = ls_tot-clabs + ls_ba-clabs.
              ls_tot-cinsm = ls_tot-cinsm + ls_ba-cinsm.
              ls_tot-cspem = ls_tot-cspem + ls_ba-cspem.
              IF lines( lt_mchb ) < lv_fetch_max.
                APPEND ls_ba TO lt_mchb.
              ENDIF.
            ENDIF.
          ENDLOOP.
        ELSE.
          SELECT SUM( clabs ) AS clabs, SUM( cinsm ) AS cinsm, SUM( cspem ) AS cspem
            FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            INTO CORRESPONDING FIELDS OF @ls_tot.
          SELECT COUNT( * ) FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            INTO @lv_total_rows.
          SELECT charg, lgort, clabs, cinsm, cspem
            FROM mchb
            WHERE matnr = @lv_matnr AND werks = @lv_plant
            ORDER BY charg, lgort
            INTO CORRESPONDING FIELDS OF TABLE @lt_mchb
            UP TO @lv_fetch_max ROWS.
        ENDIF.
      CATCH cx_root INTO DATA(lx_root).
        rs_step-status  = 'ERROR'.
        rs_step-summary = |MCHB 读取失败: { lx_root->get_text( ) }|.
        RETURN.
    ENDTRY.

    " N+1 判断是否有后续: 恰好 50 行不标截断, 51 行才标 has_more=true 并裁回 50 行
    DATA(lv_has_more) = xsdbool( lines( lt_mchb ) > gc_batch_max ).
    IF lv_has_more = abap_true.
      DATA(lv_cut) = gc_batch_max + 1.
      DELETE lt_mchb FROM lv_cut.
    ENDIF.

    LOOP AT lt_mchb INTO DATA(ls_mchb).
      APPEND VALUE #( charg = ls_mchb-charg
                      lgort = ls_mchb-lgort
                      clabs = ls_mchb-clabs
                      cinsm = ls_mchb-cinsm
                      cspem = ls_mchb-cspem ) TO ls_res-batches.
    ENDLOOP.

    ls_res-totals      = ls_tot.
    ls_res-total_rows  = lv_total_rows.
    ls_res-detail_rows = lines( ls_res-batches ).
    ls_res-has_more    = lv_has_more.
    ls_res-truncated   = COND #( WHEN lv_has_more = abap_true THEN 'X' ELSE '' ).

    IF ls_res-detail_rows = 0.
      ls_res-note = COND #( WHEN lv_lgort IS NOT INITIAL
                            THEN |工厂 { lv_plant } 库位 { lv_lgort } 的 MCHB 无批次记录(有效业务事实, 不代表全厂)。|
                            ELSE |MCHB 无批次记录: 该料号可能不是批次管理, 或当前授权范围内无批次库存(有效业务事实)。| ).
    ELSEIF lv_has_more = abap_true.
      ls_res-note = |共 { lv_total_rows } 条批次, 明细仅展示前 { gc_batch_max } 条(有后续页); totals 为范围内全部批次合计。|.
    ELSE.
      ls_res-note = |已返回全部 { ls_res-detail_rows } 条批次明细(无截断); totals 为范围内全部批次合计。|.
    ENDIF.
    IF lv_partial_auth = abap_true.
      ls_res-note = |{ ls_res-note } 注意: 仅覆盖当前账号有权限的库位, 不代表全厂批次。|.
    ENDIF.

    rs_step-status      = 'OK'.
    rs_step-rows        = ls_res-detail_rows.
    rs_step-result_json = /ui2/cl_json=>serialize(
                            data        = ls_res
                            compress    = abap_true
                            pretty_name = /ui2/cl_json=>pretty_mode-camel_case ).
    rs_step-summary     = |MCHB { lv_plant }{ COND string( WHEN lv_lgort IS NOT INITIAL THEN |/{ lv_lgort }| ) }/{ lv_matnr }: | &&
                          |{ ls_res-detail_rows }/{ lv_total_rows } 条批次| &&
                          COND #( WHEN lv_has_more = abap_true THEN `(有后续)` ELSE `` ).

  ENDMETHOD.

ENDCLASS.
