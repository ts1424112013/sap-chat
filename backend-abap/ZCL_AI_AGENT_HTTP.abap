*=======================================================================
* 对象:   ZCL_AI_AGENT_HTTP
* 用途:   浏览器 Agent 引擎(Deep Agents 浏览器版)的 SAP 服务 —— SICF 节点
*         /sap/bc/zai_agent 的处理类(IF_HTTP_EXTENSION)
*         设计: 功能计划书/Deep Agents浏览器接入/02-方案与开发计划_V2.0 §5.1
*
*         POST /run/start         { sessionId, scene, modelId, question, think, skillId, builtinVersion }
*              → { runId, model, tools:[{name,description,parameters}], systemPrompt, limits }
*         POST /chat/completions  OpenAI 兼容请求体; 头 X-Lingxi-Run = 运行号
*              → 网关响应原文(SAP 用自己的模型配置与密钥转发, 透传 tools / tool_calls)
*         POST /tools/exec        { runId, tool, args:{…}, requestId } → { ok, content, message, card? }
*              card = 报表参数卡(open_report / prefill_report), 浏览器拿到即结束运行
*         POST /run/finish        { runId, status, answer, message, skillsUsed } → { ok }
*         POST /results/export    { runId, resultId, filtersJson? } 或 { runId, querySeq } → { ok, label, rows, columns, truncated, filtered, csv }
*         POST /admin/mcp/<动作>  MCP 连接管理(V1.7, 只限管理员): list / get / save / delete / test / fetch / tools
*         POST /admin/bskill/<动作> 内置技能管理(V1.8, 只限管理员): list / get / import / active
*
* 安全:   ① 只收 POST; ② 必须带 X-Lingxi-Agent: 1(跨站表单发不出自定义头; 跨站 fetch
*           带它会触发预检, 本节点不回 CORS 头 → 浏览器拦下);
*         ③ 带 Origin 时必须与本机 Host 一致; ④ 用户 = ICF 登录用户(sy-uname),
*           浏览器发来的用户 / 工具清单 / 次数一律不信, 全部在 ZCL_AI_AGENT_SERVICE 里重新校验
*         ⑤ 模型密钥只在 SAP(ZAI_MODEL_CFG), 不回给浏览器
* 部署:   SE24 创建本类(接口 IF_HTTP_EXTENSION) → SICF 在 /sap/bc/ 下建服务 zai_agent,
*         处理程序列表填本类; 登录方式与灵犀 BSP 应用一致 → 激活
* 依赖:   ZCL_AI_AGENT_SERVICE V15.18 / ZCL_AI_LLM_CLIENT V1.7 / ZAI_BRUN
* 版本:   V1.0 20261107 首版
*         V1.1 20261107 浏览器 Agent M2: /run/start 回 skills / export; /tools/exec 回 card;
*              /run/finish 收 skillsUsed; 新路径 /results/export(依赖 ZCL_AI_AGENT_SERVICE V15.19)
*         V1.2 20261107 /run/start 收 focusArtifactId、回 answer / card(Fiori 确定性回答);
*              /tools/exec 回 datasets(界面表格 / 图表)(依赖 ZCL_AI_AGENT_SERVICE V15.20)
*         V1.3 20261108 /run/start 的 limits 多回 contextTokens(浏览器据此决定何时压缩对话)
*              (依赖 ZCL_AI_AGENT_SERVICE V15.21)
*         V1.4 20261108 /run/finish 收 steps(精简过程记录); 新路径 /run/steps(依赖 ZCL_AI_AGENT_SERVICE V15.22)
*         V1.5 20261108 ADT 代码工具: /run/start 回 adt; 新路径 /tools/audit(浏览器调 ADT 前报备 / 调完回填)
*              (依赖 ZCL_AI_AGENT_SERVICE V15.25)
*         V1.6 20261108 /run/finish 收 title(模型总结的会话标题; 依赖 ZCL_AI_AGENT_SERVICE V15.26)
*         V1.7 20261109 MCP 连接 M1(《03》〇-AU): 新路径 /admin/mcp/<动作>, 交给 ZCL_AI_MCP_SERVICE=>admin
*              (只限管理员, 在服务类里查); 工具执行仍走 /tools/exec(依赖 ZCL_AI_AGENT_SERVICE V15.29)
*         V1.8 20261110 内置技能改由 SAP 下发(《03》〇-AV): /run/start 收 builtinVersion、回 builtinVersion /
*              builtinSkills(版本号相同时不回)、skillsOpen(管理员不受技能内容保密限制); 新路径 /admin/bskill/<动作>(list / get / import / active, 只限管理员)
*              交给 ZCL_AI_BSKILL_SERVICE=>admin(依赖 ZCL_AI_AGENT_SERVICE V15.30、ZCL_AI_BSKILL_SERVICE V1.0)
*         V1.9 20261111(11.11 记录 #03): /tools/exec 里工具抛出的未捕获异常(如 CX_SY_OPEN_SQL_DATA_ERROR)
*              不再变成 500「服务内部错误」让整轮中止, 而是回滚后回 ok:false + 原因, 模型可以换参数重试或换办法
*         ★ 重贴后核对标记: INTERFACES if_http_extension; handle_request 里有
*           WHEN '/run/start' / '/chat/completions' / '/tools/exec' / '/tools/audit' / '/results/export' / '/run/finish' / '/run/steps';
*           WHEN OTHERS 里有 '/admin/mcp/' 与 zcl_ai_mcp_service=>admin( 、'/admin/bskill/' 与 zcl_ai_bskill_service=>admin(;
*           /run/start 回 builtinVersion; /tools/exec 的 browser_tool 调用包在 TRY … CATCH cx_root INTO DATA(lx_tool)
*=======================================================================
CLASS zcl_ai_agent_http DEFINITION
  PUBLIC
  FINAL
  CREATE PUBLIC .

  PUBLIC SECTION.
    INTERFACES if_http_extension.

  PROTECTED SECTION.
  PRIVATE SECTION.

    TYPES: BEGIN OF ty_start_req,
             session_id TYPE string,
             scene      TYPE string,
             model_id   TYPE string,
             question   TYPE string,
             think      TYPE abap_bool,
             skill_id   TYPE string,
             focus_artifact_id TYPE string,   " V1.2: 前端聚焦的结果(Fiori「交给模型分析」)
             builtin_version   TYPE string,   " V1.8: 浏览器手里那份内置技能的版本号
             chat_context      TYPE abap_bool,
             kb_mode           TYPE string,   " V1.10: 本轮公司知识模式 AUTO / OFF
           END OF ty_start_req.
    TYPES: BEGIN OF ty_tool_req,
             run_id     TYPE string,
             tool       TYPE string,
             request_id TYPE string,
           END OF ty_tool_req.
    TYPES: BEGIN OF ty_finish_req,
             run_id      TYPE string,
             status      TYPE string,
             answer      TYPE string,
             message     TYPE string,
             skills_used TYPE string_table,   " V1.1: 模型读过的 SAP 技能编号
             steps       TYPE zcl_ai_agent_service=>tt_bstep_in,   " V1.4: 精简过程记录
             title       TYPE string,                               " V1.6: 模型总结的会话标题
             context_seq TYPE i,
             context_summary TYPE string,
           END OF ty_finish_req.
    TYPES: BEGIN OF ty_audit_req,      " V1.5: ADT 调用报备(seq = 0)/ 回填(seq > 0)
             run_id TYPE string,
             tool   TYPE string,
             target TYPE string,
             seq    TYPE i,
             status TYPE string,
             ms     TYPE i,
             rows   TYPE i,
           END OF ty_audit_req.
    TYPES: BEGIN OF ty_steps_req,
             session_id TYPE string,
           END OF ty_steps_req.
    TYPES: BEGIN OF ty_export_req,
             run_id       TYPE string,
             result_id    TYPE string,
             filters_json TYPE string,
             query_seq    TYPE i,
           END OF ty_export_req.
    TYPES: BEGIN OF ty_direct_req,
             model_id TYPE string,
             think    TYPE string,
           END OF ty_direct_req.
    TYPES: BEGIN OF ty_chat_save_req,
             session_id TYPE string,
             model_id   TYPE string,
             question   TYPE string,
             answer     TYPE string,
             elapsed_ms TYPE i,
           END OF ty_chat_save_req.
    TYPES: BEGIN OF ty_chat_send_req,
             session_id TYPE string,
             model_id   TYPE string,
             question   TYPE string,
             think      TYPE string,
           END OF ty_chat_send_req.
    TYPES: BEGIN OF ty_kb_ask_req,
             session_mode TYPE string,
             scene        TYPE string,
             session_id TYPE string,
             request_id TYPE string,
             query      TYPE string,
             module     TYPE string,
             error_code TYPE string,
           END OF ty_kb_ask_req.

    " 写 JSON 响应
    CLASS-METHODS reply
      IMPORTING io_server TYPE REF TO if_http_server
                iv_code   TYPE i
                iv_json   TYPE string.

    " 写错误响应 { ok:false, message } (OpenAI 路径用 { error:{ message } })
    CLASS-METHODS fail
      IMPORTING io_server TYPE REF TO if_http_server
                iv_code   TYPE i
                iv_msg    TYPE string
                iv_openai TYPE abap_bool OPTIONAL.

    " JSON 字符串值(带引号, 已转义)
    CLASS-METHODS jstr
      IMPORTING iv        TYPE string
      RETURNING VALUE(rv) TYPE string.

    " 请求体 → 结构(驼峰键名)
    CLASS-METHODS parse
      IMPORTING iv_json TYPE string
      CHANGING  cs_data TYPE any.

    " Origin 与本机 Host 一致(没带 Origin 视为同源)
    CLASS-METHODS origin_ok
      IMPORTING io_server TYPE REF TO if_http_server
      RETURNING VALUE(rv) TYPE abap_bool.

ENDCLASS.



CLASS zcl_ai_agent_http IMPLEMENTATION.


  METHOD if_http_extension~handle_request.

    if_http_extension~flow_rc = if_http_extension=>co_flow_ok.

    " ---- 0. 请求方式 / 自定义头 / 来源 ----
    IF to_upper( server->request->get_header_field( '~request_method' ) ) <> 'POST'.
      fail( io_server = server iv_code = 405 iv_msg = '只接受 POST' ).
      RETURN.
    ENDIF.
    IF server->request->get_header_field( 'x-lingxi-agent' ) <> '1'.
      fail( io_server = server iv_code = 403 iv_msg = '缺少 X-Lingxi-Agent 请求头' ).
      RETURN.
    ENDIF.
    IF origin_ok( server ) = abap_false.
      fail( io_server = server iv_code = 403 iv_msg = '请求来源与本系统不一致' ).
      RETURN.
    ENDIF.

    DATA(lv_path) = to_lower( server->request->get_header_field( '~path_info' ) ).
    DATA(lv_body) = server->request->get_cdata( ).

    TRY.
        CASE lv_path.

          " ---------------- 开始运行 ----------------
          WHEN '/run/start'.
            DATA ls_start TYPE ty_start_req.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_start ).
            DATA: ls_out  TYPE zcl_ai_agent_service=>ty_brun_start,
                  lv_err  TYPE string,
                  lv_http TYPE i.
            zcl_ai_agent_service=>browser_start(
              EXPORTING iv_session_id = ls_start-session_id
                        iv_scene      = ls_start-scene
                        iv_model_id   = ls_start-model_id
                        iv_question   = ls_start-question
                        iv_skill_id   = ls_start-skill_id
                        iv_think      = COND #( WHEN ls_start-think = abap_true THEN `X` ELSE `` )
                        iv_focus_artifact_id = ls_start-focus_artifact_id
                        iv_builtin_ver = ls_start-builtin_version
                        iv_chat_context = ls_start-chat_context
                        iv_kb_mode    = ls_start-kb_mode
              IMPORTING es_start      = ls_out
                        ev_error      = lv_err
                        ev_http       = lv_http ).
            IF lv_err IS NOT INITIAL.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
              RETURN.
            ENDIF.
            COMMIT WORK.
            reply( io_server = server iv_code = 200
                   iv_json = |\{"ok":true,"runId":{ jstr( ls_out-run_id ) },"model":{ jstr( ls_out-model ) },| &&
                             |"tools":{ ls_out-tools_json },"systemPrompt":{ jstr( ls_out-system ) },| &&
                             |"skills":{ COND string( WHEN ls_out-skills_json IS INITIAL THEN `[]` ELSE ls_out-skills_json ) },| &&
                             |"export":{ COND string( WHEN ls_out-export = abap_true THEN `true` ELSE `false` ) },| &&
                             |"exportFilters":{ COND string( WHEN ls_out-export = abap_true THEN `true` ELSE `false` ) },| &&
                             |"adt":{ COND string( WHEN ls_out-adt = abap_true THEN `true` ELSE `false` ) },| &&
                             |"builtinVersion":{ jstr( ls_out-builtin_ver ) },| &&
                             |"skillsOpen":{ COND string( WHEN ls_out-skills_open = abap_true THEN `true` ELSE `false` ) },| &&
                             COND string( WHEN ls_out-builtin_json IS NOT INITIAL THEN |"builtinSkills":{ ls_out-builtin_json },| ) &&
                             |"answer":{ jstr( ls_out-answer ) },| &&
                             COND string( WHEN ls_out-card IS NOT INITIAL THEN |"card":{ ls_out-card },| ) &&
                             COND string( WHEN ls_out-chat_context IS NOT INITIAL THEN |"chatContext":{ ls_out-chat_context },| ) &&
                             COND string( WHEN ls_out-last_result_filter IS NOT INITIAL THEN |"lastResultFilter":{ ls_out-last_result_filter },| ) &&
                             COND string( WHEN ls_out-direct_llm IS NOT INITIAL THEN |"directLlm":{ ls_out-direct_llm },| ) &&
                             COND string( WHEN ls_out-kb_json IS NOT INITIAL THEN |"kb":{ ls_out-kb_json },| ) &&
                             |"limits":\{"maxModelCalls":{ ls_out-max_model },"maxToolCalls":{ ls_out-max_tool },| &&
                             |"modelTimeoutMs":{ ls_out-model_timeout_ms },| &&
                             |"contextTokens":{ ls_out-ctx_tokens },| &&
                             |"recursionLimit":{ ( ls_out-max_model + ls_out-max_tool ) * 2 + 10 }\}\}| ).

          " ---------------- 一轮模型调用(OpenAI 兼容) ----------------
          WHEN '/chat/completions'.
            DATA: lv_code TYPE i,
                  lv_resp TYPE string.
            zcl_ai_agent_service=>browser_model(
              EXPORTING iv_run_id = server->request->get_header_field( 'x-lingxi-run' )
                        iv_body   = lv_body
              IMPORTING ev_code   = lv_code
                        ev_resp   = lv_resp
                        ev_error  = lv_err ).
            COMMIT WORK.
            IF lv_code = 200 AND lv_err IS INITIAL.
              reply( io_server = server iv_code = 200 iv_json = lv_resp ).
            ELSE.
              fail( io_server = server iv_code = COND #( WHEN lv_code >= 400 THEN lv_code ELSE 502 )
                    iv_msg = lv_err iv_openai = abap_true ).
            ENDIF.

          " ---------------- 执行一个工具 ----------------
          WHEN '/tools/exec'.
            DATA ls_tool TYPE ty_tool_req.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_tool ).
            IF ls_tool-run_id <> server->request->get_header_field( 'x-lingxi-run' ).
              fail( io_server = server iv_code = 400 iv_msg = '运行号不一致' ).
              RETURN.
            ENDIF.
            DATA: lv_ok      TYPE abap_bool,
                  lv_content TYPE string,
                  lv_msg     TYPE string,
                  lv_card    TYPE string,
                  lv_ds      TYPE string,
                  lv_query_seq TYPE i.
            " V1.9: 工具内部的异常只算这一步失败(回给模型), 不中止整轮
            TRY.
                zcl_ai_agent_service=>browser_tool(
                  EXPORTING iv_run_id  = ls_tool-run_id
                            iv_tool    = ls_tool-tool
                            iv_args    = zcl_ai_agent_guard=>extract_args_object( lv_body )
                            iv_request_id = ls_tool-request_id
                  IMPORTING ev_ok      = lv_ok
                            ev_content = lv_content
                            ev_message = lv_msg
                            ev_http    = lv_http
                            ev_card    = lv_card
                            ev_datasets = lv_ds
                            ev_query_seq = lv_query_seq ).
              CATCH cx_root INTO DATA(lx_tool).
                ROLLBACK WORK.
                CLEAR: lv_content, lv_card, lv_ds, lv_query_seq.
                lv_ok   = abap_false.
                lv_http = 200.
                lv_msg  = |工具 { ls_tool-tool } 执行出错({ substring_after( val = cl_abap_classdescr=>get_class_name( lx_tool ) sub = '=' ) }): | &&
                          |{ lx_tool->get_text( ) }。请检查参数(如对象名、表名是否写对)后换参数重试, 或换别的办法|.
            ENDTRY.
            COMMIT WORK.
            IF lv_http <> 200.
              fail( io_server = server iv_code = lv_http iv_msg = lv_msg ).
            ELSE.
              reply( io_server = server iv_code = 200
                     iv_json = |\{"ok":{ COND string( WHEN lv_ok = abap_true THEN `true` ELSE `false` ) },| &&
                               |"content":{ jstr( lv_content ) },"message":{ jstr( lv_msg ) }| &&
                               COND string( WHEN lv_card IS NOT INITIAL THEN |,"card":{ lv_card }| ) &&
                               COND string( WHEN lv_ds IS NOT INITIAL THEN |,"datasets":{ lv_ds }| ) &&
                               COND string( WHEN lv_query_seq > 0 THEN |,"querySeq":{ lv_query_seq }| ) && |\}| ).
            ENDIF.

          " ---------------- V1.5: ADT 代码工具调用报备 / 回填(浏览器直连 /sap/bc/adt 前后各一次) ----------------
          WHEN '/tools/audit'.
            DATA: ls_aud  TYPE ty_audit_req,
                  lv_aseq TYPE i,
                  lv_aok  TYPE abap_bool,
                  lv_amsg TYPE string.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_aud ).
            IF ls_aud-run_id <> server->request->get_header_field( 'x-lingxi-run' ).
              fail( io_server = server iv_code = 400 iv_msg = '运行号不一致' ).
              RETURN.
            ENDIF.
            zcl_ai_agent_service=>browser_audit(
              EXPORTING iv_run_id  = ls_aud-run_id
                        iv_tool    = ls_aud-tool
                        iv_target  = ls_aud-target
                        iv_seq     = ls_aud-seq
                        iv_status  = ls_aud-status
                        iv_ms      = ls_aud-ms
                        iv_rows    = ls_aud-rows
              IMPORTING ev_seq     = lv_aseq
                        ev_ok      = lv_aok
                        ev_message = lv_amsg
                        ev_http    = lv_http ).
            IF lv_http <> 200.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_amsg ).
              RETURN.
            ENDIF.
            COMMIT WORK.
            reply( io_server = server iv_code = 200
                   iv_json = |\{"ok":{ COND string( WHEN lv_aok = abap_true THEN `true` ELSE `false` ) },| &&
                             |"seq":{ lv_aseq },"message":{ jstr( lv_amsg ) }\}| ).

          " ---------------- 导出报表结果(可选筛选条件；浏览器写进用户文件夹) ----------------
          WHEN '/results/export'.
            DATA ls_exp TYPE ty_export_req.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_exp ).
            IF ls_exp-run_id <> server->request->get_header_field( 'x-lingxi-run' ).
              fail( io_server = server iv_code = 400 iv_msg = '运行号不一致' ).
              RETURN.
            ENDIF.
            DATA: lv_csv      TYPE string,
                  lv_label    TYPE string,
                  lv_rows     TYPE i,
                  lv_cols     TYPE i,
                  lv_trunc    TYPE abap_bool,
                  lv_filtered TYPE abap_bool.
            zcl_ai_agent_service=>browser_export(
              EXPORTING iv_run_id    = ls_exp-run_id
                        iv_result_id = ls_exp-result_id
                        iv_filters_json = ls_exp-filters_json
                        iv_query_seq = ls_exp-query_seq
              IMPORTING ev_csv       = lv_csv
                        ev_label     = lv_label
                        ev_rows      = lv_rows
                        ev_cols      = lv_cols
                        ev_trunc     = lv_trunc
                        ev_filtered  = lv_filtered
                        ev_error     = lv_err
                        ev_http      = lv_http ).
            COMMIT WORK.
            IF lv_http <> 200.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSEIF lv_err IS NOT INITIAL.
              reply( io_server = server iv_code = 200 iv_json = |\{"ok":false,"message":{ jstr( lv_err ) }\}| ).
            ELSE.
              reply( io_server = server iv_code = 200
                     iv_json = |\{"ok":true,"label":{ jstr( lv_label ) },"rows":{ lv_rows },"columns":{ lv_cols },| &&
                               |"truncated":{ COND string( WHEN lv_trunc = abap_true THEN `true` ELSE `false` ) },| &&
                               |"filtered":{ COND string( WHEN lv_filtered = abap_true THEN `true` ELSE `false` ) },| &&
                               COND string( WHEN ls_exp-query_seq > 0 THEN |"querySeq":{ ls_exp-query_seq },| ) &&
                               |"csv":{ jstr( lv_csv ) }\}| ).
            ENDIF.

          " ---------------- 结束运行(写回会话) ----------------
          WHEN '/run/finish'.
            DATA ls_fin TYPE ty_finish_req.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_fin ).
            zcl_ai_agent_service=>browser_finish(
              EXPORTING iv_run_id  = ls_fin-run_id
                        iv_status  = ls_fin-status
                        iv_answer  = ls_fin-answer
                        iv_message = ls_fin-message
                        it_skills  = ls_fin-skills_used
                        it_steps   = ls_fin-steps
                        iv_title   = ls_fin-title
                        iv_context_seq = ls_fin-context_seq
                        iv_context_summary = ls_fin-context_summary
              IMPORTING ev_error   = lv_err
                        ev_http    = lv_http ).
            IF lv_err IS NOT INITIAL.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
              RETURN.
            ENDIF.
            COMMIT WORK.
            reply( io_server = server iv_code = 200 iv_json = '{"ok":true}' ).

          " ---------------- V1.4: 会话里新引擎各轮的过程记录(刷新 / 重开会话时画回来) ----------------
          WHEN '/run/steps'.
            DATA: ls_sreq TYPE ty_steps_req,
                  lv_sjs  TYPE string.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_sreq ).
            zcl_ai_agent_service=>browser_steps(
              EXPORTING iv_session_id = ls_sreq-session_id
              IMPORTING ev_json       = lv_sjs
                        ev_error      = lv_err
                        ev_http       = lv_http ).
            IF lv_err IS NOT INITIAL.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSE.
              reply( io_server = server iv_code = 200 iv_json = lv_sjs ).
            ENDIF.

          " ---------------- 前端直连流式: 获取当前模型直连配置 ----------------
          WHEN '/direct/model'.
            DATA: ls_dreq TYPE ty_direct_req,
                  lv_djs  TYPE string.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_dreq ).
            zcl_ai_agent_service=>browser_direct_cfg(
              EXPORTING iv_model_id = ls_dreq-model_id
                        iv_think    = ls_dreq-think
              IMPORTING ev_json     = lv_djs
                        ev_error    = lv_err
                        ev_http     = lv_http ).
            IF lv_err IS NOT INITIAL.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSE.
              reply( io_server = server iv_code = 200 iv_json = lv_djs ).
            ENDIF.

          " ---------------- 前端直连流式(对话模式): 问答落库 ----------------
          WHEN '/chat/save'.
            DATA ls_csave TYPE ty_chat_save_req.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_csave ).
            zcl_ai_agent_service=>browser_chat_save(
              EXPORTING iv_session_id = ls_csave-session_id
                        iv_model_id   = ls_csave-model_id
                        iv_question   = ls_csave-question
                        iv_answer     = ls_csave-answer
                        iv_ms         = ls_csave-elapsed_ms
              IMPORTING ev_error      = lv_err
                        ev_http       = lv_http ).
            IF lv_err IS NOT INITIAL.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSE.
              COMMIT WORK.
              reply( io_server = server iv_code = 200 iv_json = '{"ok":true}' ).
            ENDIF.

          " ---------------- 对话模式多模态(图片)经 SAP 转发并落库 ----------------
          WHEN '/chat/send'.
            DATA: ls_csend TYPE ty_chat_send_req,
                  lv_cjs   TYPE string.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_csend ).
            zcl_ai_agent_service=>browser_chat_send(
              EXPORTING iv_session_id = ls_csend-session_id
                        iv_model_id   = ls_csend-model_id
                        iv_question   = ls_csend-question
                        iv_body       = lv_body
                        iv_think      = ls_csend-think
              IMPORTING ev_json       = lv_cjs
                        ev_error      = lv_err
                        ev_http       = lv_http ).
            IF lv_err IS NOT INITIAL.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSE.
              COMMIT WORK.
              reply( io_server = server iv_code = 200 iv_json = lv_cjs ).
            ENDIF.

          " ---------------- 公司知识服务能力与开关状态 ----------------
          WHEN '/knowledge/config'.
            IF zcl_ai_kb_service=>user_allowed( ) = abap_false.
              fail( io_server = server iv_code = 403 iv_msg = '你还没有被赋予此功能的使用权限，请联系管理员' ).
            ELSE.
              reply( io_server = server iv_code = 200 iv_json = zcl_ai_kb_service=>capabilities_json( ) ).
            ENDIF.

          " ---------------- 显式「只查公司知识」(SAP 直接落库与幂等去重) ----------------
          WHEN '/knowledge/ask'.
            DATA: ls_kreq TYPE ty_kb_ask_req,
                  lv_kjs  TYPE string.
            parse( EXPORTING iv_json = lv_body CHANGING cs_data = ls_kreq ).
            IF ls_kreq-error_code IS INITIAL AND lv_body CS '"error_code"'.
              DATA(lo_ksh) = NEW zcl_ai_odata_shaper( ).
              IF lo_ksh->parse( lv_body ) = abap_true.
                ls_kreq-error_code = lo_ksh->text( lo_ksh->child( iv_id = lo_ksh->root( ) iv_name = 'error_code' ) ).
              ENDIF.
            ENDIF.
            zcl_ai_kb_service=>ask_and_save(
              EXPORTING iv_session_id = ls_kreq-session_id
                        iv_request_id = ls_kreq-request_id
                        iv_session_mode = ls_kreq-session_mode
                        iv_scene      = ls_kreq-scene
                        iv_query      = ls_kreq-query
                        iv_module     = ls_kreq-module
                        iv_error_code = ls_kreq-error_code
              IMPORTING ev_json       = lv_kjs
                        ev_error      = lv_err
                        ev_http       = lv_http ).
            IF lv_err IS NOT INITIAL.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSE.
              COMMIT WORK.
              reply( io_server = server iv_code = 200 iv_json = lv_kjs ).
            ENDIF.

          " ---------------- 公司知识使用反馈(仅脱敏元数据) ----------------
          WHEN '/knowledge/feedback'.
            DATA lv_fbjs TYPE string.
            zcl_ai_kb_service=>record_feedback(
              EXPORTING iv_body  = lv_body
              IMPORTING ev_json  = lv_fbjs
                        ev_error = lv_err
                        ev_http  = lv_http ).
            IF lv_err IS NOT INITIAL.
              ROLLBACK WORK.
              fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
            ELSE.
              COMMIT WORK.
              reply( io_server = server iv_code = 200 iv_json = lv_fbjs ).
            ENDIF.

          WHEN OTHERS.
            " ---------------- V1.7: MCP 连接管理(只限管理员, 在 ZCL_AI_MCP_SERVICE 里查) ----------------
            IF strlen( lv_path ) > 11 AND substring( val = lv_path len = 11 ) = '/admin/mcp/'.
              DATA lv_mjs TYPE string.
              zcl_ai_mcp_service=>admin( EXPORTING iv_action = substring( val = lv_path off = 11 )
                                                   iv_body   = lv_body
                                         IMPORTING ev_json   = lv_mjs
                                                   ev_http   = lv_http
                                                   ev_error  = lv_err ).
              IF lv_err IS NOT INITIAL.
                ROLLBACK WORK.
                fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
                RETURN.
              ENDIF.
              COMMIT WORK.
              reply( io_server = server iv_code = 200 iv_json = lv_mjs ).
            " ---------------- V1.8: 内置技能管理(只限管理员, 在 ZCL_AI_BSKILL_SERVICE 里查) ----------------
            ELSEIF strlen( lv_path ) > 14 AND substring( val = lv_path len = 14 ) = '/admin/bskill/'.
              DATA lv_bjs TYPE string.
              zcl_ai_bskill_service=>admin( EXPORTING iv_action = substring( val = lv_path off = 14 )
                                                      iv_body   = lv_body
                                            IMPORTING ev_json   = lv_bjs
                                                      ev_http   = lv_http
                                                      ev_error  = lv_err ).
              IF lv_err IS NOT INITIAL.
                ROLLBACK WORK.
                fail( io_server = server iv_code = lv_http iv_msg = lv_err ).
                RETURN.
              ENDIF.
              COMMIT WORK.
              reply( io_server = server iv_code = 200 iv_json = lv_bjs ).
            ELSE.
              fail( io_server = server iv_code = 404 iv_msg = |未知路径 { lv_path }| ).
            ENDIF.
        ENDCASE.

      CATCH cx_root INTO DATA(lx).
        ROLLBACK WORK.
        fail( io_server = server iv_code = 500 iv_msg = |服务内部错误: { lx->get_text( ) }|
              iv_openai = xsdbool( lv_path = '/chat/completions' ) ).
    ENDTRY.

  ENDMETHOD.


  METHOD reply.

    io_server->response->set_status( code = iv_code reason = COND #( WHEN iv_code = 200 THEN `OK` ELSE `Error` ) ).
    io_server->response->set_header_field( name = 'Content-Type' value = 'application/json; charset=utf-8' ).
    io_server->response->set_header_field( name = 'Cache-Control' value = 'no-store' ).
    io_server->response->set_cdata( iv_json ).

  ENDMETHOD.


  METHOD fail.

    DATA(lv_msg) = COND string( WHEN iv_msg IS INITIAL THEN `请求失败` ELSE iv_msg ).
    reply( io_server = io_server
           iv_code   = COND #( WHEN iv_code >= 400 THEN iv_code ELSE 500 )
           iv_json   = COND #( WHEN iv_openai = abap_true
                               THEN |\{"error":\{"message":{ jstr( lv_msg ) },"type":"lingxi_error"\}\}|
                               ELSE |\{"ok":false,"message":{ jstr( lv_msg ) }\}| ) ).

  ENDMETHOD.


  METHOD jstr.

    rv = /ui2/cl_json=>serialize( data = iv ).
    IF rv IS INITIAL.
      rv = '""'.
    ENDIF.

  ENDMETHOD.


  METHOD parse.

    IF iv_json IS INITIAL.
      RETURN.
    ENDIF.
    /ui2/cl_json=>deserialize( EXPORTING json        = iv_json
                                         pretty_name = /ui2/cl_json=>pretty_mode-camel_case
                               CHANGING  data        = cs_data ).

  ENDMETHOD.


  METHOD origin_ok.

    rv = abap_true.
    DATA(lv_origin) = to_lower( io_server->request->get_header_field( 'origin' ) ).
    IF lv_origin IS INITIAL.
      RETURN.
    ENDIF.
    " https://host:port → host:port
    DATA(lv_o_host) = lv_origin.
    REPLACE FIRST OCCURRENCE OF REGEX '^https?://' IN lv_o_host WITH ``.
    DATA(lv_host) = to_lower( io_server->request->get_header_field( 'host' ) ).
    IF lv_o_host = lv_host.
      RETURN.
    ENDIF.
    " 经 Web Dispatcher / 反向代理时, 浏览器看到的主机名在 X-Forwarded-Host
    DATA(lv_fwd) = to_lower( io_server->request->get_header_field( 'x-forwarded-host' ) ).
    IF lv_fwd IS NOT INITIAL AND ( lv_o_host = lv_fwd OR lv_fwd = |{ lv_o_host }:443| ).
      RETURN.
    ENDIF.
    " 默认端口: Origin 不带 :443 / :80, Host 可能带
    IF lv_host = |{ lv_o_host }:443| OR lv_host = |{ lv_o_host }:80|.
      RETURN.
    ENDIF.
    rv = abap_false.

  ENDMETHOD.

ENDCLASS.
