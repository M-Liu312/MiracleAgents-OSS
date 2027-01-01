!ifndef BUILD_UNINSTALLER

!include MUI2.nsh
!include nsDialogs.nsh
!include LogicLib.nsh

!ifndef EM_SETPASSWORDCHAR
  !define EM_SETPASSWORDCHAR 0x00CC
!endif

Var MaBaseEdit
Var MaModelEdit
Var MaKeyEdit

!macro customPageAfterChangeDir
  Page custom MaApiPageCreate MaApiPageLeave
!macroend

Function MaApiPageCreate
  !insertmacro MUI_HEADER_TEXT "配置默认模型 API" "使用 codex 可跳过此页。API 密钥仅在测试通过后加密保存。"

  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 20u "支持任意 OpenAI Chat Completions 兼容服务，例如 OpenAI、API Fan、DeepSeek、Kimi 等。"
  Pop $1

  ${NSD_CreateLabel} 0 24u 100% 12u "API Base URL"
  Pop $1
  ${NSD_CreateText} 0 36u 100% 14u "https://api.openai.com/v1"
  Pop $MaBaseEdit

  ${NSD_CreateLabel} 0 54u 100% 12u "模型 ID"
  Pop $1
  ${NSD_CreateText} 0 66u 100% 14u "gpt-4o-mini"
  Pop $MaModelEdit

  ${NSD_CreateLabel} 0 84u 100% 12u "API Key（留空后点击“安装”即跳过）"
  Pop $1
  ${NSD_CreateText} 0 96u 100% 14u ""
  Pop $MaKeyEdit
  SendMessage $MaKeyEdit ${EM_SETPASSWORDCHAR} 0x25CF 0

  ${NSD_CreateLabel} 0 118u 100% 24u "填写后会发送测试请求，通过后加密保存为默认模型。也可稍后在“设置 → 模型连接”配置。"
  Pop $1

  nsDialogs::Show
FunctionEnd

Function MaApiPageLeave
  ${NSD_GetText} $MaBaseEdit $R0
  ${NSD_GetText} $MaModelEdit $R1
  ${NSD_GetText} $MaKeyEdit $R2

  StrCpy $R3 "0"
  ${If} $R2 != ""
    StrCpy $R3 "1"

    ${If} $R0 == ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "请填写 API Base URL；如果暂时不配置，请清空 API Key 后点击“安装”。"
      Abort
    ${EndIf}

    ${If} $R1 == ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "请填写模型 ID；如果暂时不配置，请清空 API Key 后点击“安装”。"
      Abort
    ${EndIf}
  ${EndIf}

  CreateDirectory "$PLUGINSDIR"
  WriteINIStr "$PLUGINSDIR\ma-bootstrap.ini" "provider" "enabled" "$R3"
  WriteINIStr "$PLUGINSDIR\ma-bootstrap.ini" "provider" "baseUrl" "$R0"
  WriteINIStr "$PLUGINSDIR\ma-bootstrap.ini" "provider" "model" "$R1"
  WriteINIStr "$PLUGINSDIR\ma-bootstrap.ini" "provider" "apiKey" "$R2"
FunctionEnd

!macro customInstall
  ${If} ${FileExists} "$PLUGINSDIR\ma-bootstrap.ini"
    DetailPrint "正在验证安装向导中的模型配置..."
    ExecWait '"$appExe" --ma-provision="$PLUGINSDIR\ma-bootstrap.ini" --ma-provision-result="$PLUGINSDIR\ma-provision-result.ini"' $0

    ${IfNot} ${Silent}
      ${If} ${FileExists} "$PLUGINSDIR\ma-provision-result.ini"
        ReadINIStr $R5 "$PLUGINSDIR\ma-provision-result.ini" "result" "status"
        ${If} $R5 == "error"
          ReadINIStr $R6 "$PLUGINSDIR\ma-provision-result.ini" "result" "message"
          MessageBox MB_OK|MB_ICONEXCLAMATION "模型自动配置未通过，安装将继续。$\r$\n$\r$\n$R6$\r$\n$\r$\n可在启动后进入“设置 → 模型连接”重新配置。"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!endif
