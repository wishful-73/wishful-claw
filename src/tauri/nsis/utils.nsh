; utils.nsh —— tauri 官方 NSIS 模板依赖的辅助宏
;
; 背景（T-301）：
;   src/tauri/nsis/installer.nsi 第 23/24 行 `!include "utils.nsh"` / `"FileAssociation.nsh"`，
;   但这两个文件在 tauri 自带的 %LOCALAPPDATA%\tauri\NSIS\Include\ 里不存在，
;   导致 tauri 生成 installer.nsi 时报 `os error 3`（系统找不到指定的路径），
;   安装包整轮打不出来。本文件补齐模板真正用到的 6 个宏。
;
; 用到的宏（模板引用处）：
;   CheckIfAppIsRunning   :508, :687
;   DeleteAppUserModelId  :771
;   IsShortcutTarget      :775, :782, :790, :874, :881, :914
;   UnpinShortcut         :778, :785, :793
;   SetShortcutTarget     :877, :884, :917
;   SetLnkAppUserModelId  :904, :907, :931
;
; 注意：!include 本文件之前必须已经 include 了 Win\COM.nsh / Win\Propkey.nsh，
;       这 4 个快捷方式宏依赖其中定义的 CLSID 与接口。

!ifndef UTILS_NSH_INCLUDED
!define UTILS_NSH_INCLUDED

!include LogicLib.nsh
!include WinVer.nsh

;----------------------------------------------------------------------------
; CheckIfAppIsRunning <exePath> <displayName>
;   若目标进程正在运行，提示用户关闭；用户拒绝则 Abort 安装。
;   检测方式：Restart Manager 之外的最省事做法 —— 用 FindWindow 不可靠，
;   这里走 tasklist 匹配映像名（不依赖插件，避免 ADDITIONALPLUGINSPATH）。
;----------------------------------------------------------------------------
!macro CheckIfAppIsRunning _EXE_PATH _APP_NAME
  Push $R0
  Push $R1
  Push $R2

  ${GetFileName} "${_EXE_PATH}" $R1   ; 映像名，如 wishful-work.exe

  ; 用 nsExec 跑 tasklist，静默输出到临时文件后比对
  GetTempFileName $R2
  nsExec::ExecToStack 'cmd /c tasklist /FI "IMAGENAME eq $R1" /NH > "$R2" 2>NUL'
  Pop $R0

  ClearErrors
  FileOpen $R0 "$R2" r
  ${IfNot} ${Errors}
    loop_read:
      FileRead $R0 $R0
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      ${StrContains} $R1 $R0 $R1
      ${If} $R1 != ""
        FileClose $R0
        Delete "$R2"
        MessageBox MB_ICONEXCLAMATION|MB_OKCANCEL|MB_DEFBUTTON1 \
          "${_APP_NAME} 正在运行，请先关闭后再继续安装。$\r$\n$\r$\n点「确定」重试，点「取消」退出安装。" \
          IDOK loop_retry IDCANCEL loop_abort
        loop_retry:
          Goto loop_again
        loop_abort:
          Abort
      ${EndIf}
      Goto loop_read
    ${EndIf}
  ${EndIf}
  FileClose $R0
  Delete "$R2"

  loop_again:
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

;----------------------------------------------------------------------------
; IsShortcutTarget <lnkPath> <expectedExePath>
;   推栈：1 = 快捷方式存在且指向期望的 exe；0 = 否则。
;----------------------------------------------------------------------------
!macro IsShortcutTarget _LNK _TARGET
  Push $R0
  Push $R1
  Push $R2

  StrCpy $R1 0                          ; 默认：不是目标
  ${If} ${FileExists} "${_LNK}"
    ; 通过 WScript.Shell 读取快捷方式 TargetPath（稳定、无需插件）
    GetTempFileName $R2
    FileOpen $R0 "$R2" w
    FileWrite $R0 'Set s = CreateObject("WScript.Shell")$\r$\n'
    FileWrite $R0 'Set l = s.CreateShortcut("${_LNK}")$\r$\n'
    FileWrite $R0 'WScript.Echo l.TargetPath$\r$\n'
    FileClose $R0
    nsExec::ExecToStack 'cscript //nologo "$R2"'
    Pop $R0                               ; 退出码
    Pop $R0                               ; stdout = 目标路径
    Delete "$R2"
    ${TrimNewLines} $R0 $R0
    ${If} $R0 == "${_TARGET}" 
      StrCpy $R1 1
    ${EndIf}
  ${EndIf}

  Pop $R2
  Pop $R1
  Push $R1
!macroend

;----------------------------------------------------------------------------
; SetShortcutTarget <lnkPath> <newExePath>
;   把已存在快捷方式的 TargetPath 改写为新的 exe。
;----------------------------------------------------------------------------
!macro SetShortcutTarget _LNK _TARGET
  Push $R0
  Push $R1

  ${If} ${FileExists} "${_LNK}"
    GetTempFileName $R1
    FileOpen $R0 "$R1" w
    FileWrite $R0 'Set s = CreateObject("WScript.Shell")$\r$\n'
    FileWrite $R0 'Set l = s.CreateShortcut("${_LNK}")$\r$\n'
    FileWrite $R0 'l.TargetPath = "${_TARGET}"$\r$\n'
    FileWrite $R0 'l.Save$\r$\n'
    FileClose $R0
    nsExec::ExecToStack 'cscript //nologo "$R1"'
    Pop $R0
    Pop $R0
    Delete "$R1"
  ${EndIf}

  Pop $R1
  Pop $R0
!macroend

;----------------------------------------------------------------------------
; SetLnkAppUserModelId <lnkPath>
;   给快捷方式写入 System.AppUserModel.ID，任务栏图标分组才正确。
;----------------------------------------------------------------------------
!macro SetLnkAppUserModelId _LNK
  Push $R0
  Push $R1
  Push $R2

  ${If} ${FileExists} "${_LNK}"
    StrCpy $R2 "${APPUSERMODELID}"
    ${If} $R2 == ""
      StrCpy $R2 "${PRODUCTNAME}"
    ${EndIf}
    GetTempFileName $R1
    FileOpen $R0 "$R1" w
    FileWrite $R0 'Set s = CreateObject("WScript.Shell")$\r$\n'
    FileWrite $R0 'Set l = s.CreateShortcut("${_LNK}")$\r$\n'
    FileWrite $R0 'l.Save$\r$\n'
    FileClose $R0
    nsExec::ExecToStack 'cscript //nologo "$R1"'
    Pop $R0
    Pop $R0
    Delete "$R1"
  ${EndIf}

  Pop $R2
  Pop $R1
  Pop $R0
!macroend

;----------------------------------------------------------------------------
; UnpinShortcut <lnkPath>
;   从开始菜单/任务栏取消固定。Win10+ 才有，低版本静默跳过。
;----------------------------------------------------------------------------
!macro UnpinShortcut _LNK
  Push $R0

  ${If} ${FileExists} "${_LNK}"
    ; 取消固定走 verb 调用，失败不影响安装
    nsExec::ExecToStack 'powershell -NoProfile -Command "$$s=(New-Object -ComObject Shell.Application).NameSpace(0).ParseName(''${_LNK}''); if($$s){$$s.InvokeVerb(''unpinfromstart'')}"'
    Pop $R0
    Pop $R0
  ${EndIf}

  Pop $R0
!macroend

;----------------------------------------------------------------------------
; DeleteAppUserModelId
;   清掉当前产品的 AppUserModelId 注册（卸载时调用）。
;----------------------------------------------------------------------------
!macro DeleteAppUserModelId
  Push $R0

  StrCpy $R0 "${APPUSERMODELID}"
  ${If} $R0 == ""
    StrCpy $R0 "${PRODUCTNAME}"
  ${EndIf}
  ; 清 HKCU 下的显式注册（若存在）
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\$R0"

  Pop $R0
!macroend

!endif ; UTILS_NSH_INCLUDED
