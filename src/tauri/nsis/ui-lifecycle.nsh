Var InstallerProgressWindow

Function InstallerGuiInit
    HideWindow
    ; T-328: WS_MINIMIZEBOX dropped (0x800A0000 -> 0x80080000). Both title-bar buttons are
    ; self-drawn, so the style only gates what the system menu and Alt+Space offer -- minimise
    ; there was the last way to lose the installer window. Close (WS_SYSMENU) stays usable.
    System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -16, i 0x80080000)'
    System::Call 'user32::GetDC(p $HWNDPARENT) p.r0'
    System::Call 'gdi32::GetDeviceCaps(p r0, i 88) i.s'
    Pop $InstallerDpi
    System::Call 'user32::ReleaseDC(p $HWNDPARENT, p r0)'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_WINDOW_WIDTH}, i $InstallerDpi, i 96) i.r2'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_WINDOW_HEIGHT}, i $InstallerDpi, i 96) i.r3'
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i 0, i 0, i r2, i r3, i 0x16)'
    ; Centring lives in the DLL: GetSystemMetrics and SetWindowPos disagreed about units
    ; under 150% scaling, so the window was placed 30px past the right edge and 125px past
    ; the bottom edge (T-327). InstallerApplyFrame now measures the window it actually got
    ; and centres that against the monitor work area -- both read through the same API family.
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerApplyFrame(p $HWNDPARENT) i.r0 ?c'
    ${If} $0 < 0
        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
        SetErrorLevel 2
        Quit
    ${EndIf}
    GetDlgItem $0 $HWNDPARENT 1
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 2
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 3
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 1028
    ShowWindow $0 0
    GetDlgItem $0 $HWNDPARENT 1256
    ShowWindow $0 0
FunctionEnd

Function InstallerWelcome
    ; electron-builder's ${isUpdated} skip is not applicable: the Tauri template
    ; always shows the welcome page so the user can pick the install location.
    StrCpy $InstallerPhase "welcome"
    Call InstallerCreate
FunctionEnd

Function InstallerBeforeInstall
    SetAutoClose true
    Call InstallerPreflight
    ${If} $InstallerError != ""
        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError" /SD IDOK
        SetErrorLevel 2
        Quit
    ${EndIf}
    Call InstallerCheckAppRunning
FunctionEnd

Function InstallerProgressShow
    ; Only the stock worker executes installation; this overlay runs on the UI thread.
    ShowWindow $mui.InstFilesPage 0
    StrCpy $0 0
    StrCpy $1 "$PLUGINSDIR\brand-2x.bmp"
    ${If} $InstallerTheme == "dark"
        StrCpy $0 1
        StrCpy $1 "$PLUGINSDIR\brand-dark-2x.bmp"
    ${EndIf}
    ; T-325: the tagline is no longer part of the bitmap, so the page passes its own line in.
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerShowProgress(p $HWNDPARENT, p $mui.InstFilesPage.ProgressBar, i r0, i $InstallerDpi, w r1, w "$(INSTALLER_TAGLINE_PROGRESS)", w "$(INSTALLER_NATIVE_PROGRESS)", w "$(INSTALLER_PROGRESS_EXTRACT)", w "$(INSTALLER_PROGRESS_COPY)", w "$(INSTALLER_PROGRESS_REGISTER)", w "$(INSTALLER_PROGRESS_CLEAN)", w "$(INSTALLER_ABORT_CONFIRM)") p.s ?c'
    Pop $InstallerProgressWindow
    ${If} $InstallerProgressWindow == 0
        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
        SetErrorLevel 2
        Quit
    ${EndIf}
    System::Call 'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.Ready", p 1)'
    ShowWindow $HWNDPARENT 5
FunctionEnd

Function .onInstFailed
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_FAILED)" /SD IDOK
    SetErrorLevel 2
    Quit
FunctionEnd

; electron-builder exposed this as the customCheckAppRunning macro; the Tauri template has
; no such hook, so it is a plain function called from InstallerBeforeInstall.
; window-frame.dll returns 0 while the executable runs, 1 when it is absent, and a negative
; value when the process list cannot be read. Reading that as "> 0 means running" inverted
; the whole check and made every install claim the app was up.
; T-377: the check moved from "this one exe" to "anything running under $INSTDIR". Naming two
; executables missed the sidecar's node.exe, which holds files under $INSTDIR just as much.
Function InstallerProbeAppRunning
    StrCpy $InstallerAppRunning 0
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerFindProcessUnder(w "$INSTDIR") i.R0 ?c'
    ${If} $R0 < 0
        StrCpy $InstallerAppRunning -1
    ${ElseIf} $R0 == 0
        StrCpy $InstallerAppRunning 1
    ${EndIf}
FunctionEnd

; T-323: the installer used to stop at "quit from the tray and try again". Now it offers to end
; the running copy itself.
; T-377: the offer used to be repeated by the install page's own guard, so the same question could
; be asked twice; $InstallerStopConfirmed makes the bail-out silent after the first answer. The stop
; call now covers the whole install directory (app + worker + sidecar node + anything added later)
; and waits by polling instead of a fixed 800ms guess.
Function InstallerConfirmStopApp
    ${If} $InstallerStopConfirmed == 0
        MessageBox MB_YESNO|MB_ICONQUESTION "$(INSTALLER_RUNNING_STOP)" /SD IDNO IDNO done
        StrCpy $InstallerStopConfirmed 1
    ${EndIf}
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerStopProcessesUnder(w "$INSTDIR") i.r0 ?c'
    ; 17 x 300ms = 5.1s ceiling; the loop leaves as soon as the directory is clear.
    StrCpy $1 0
    ${Do}
        Sleep 300
        Call InstallerProbeAppRunning
        ${If} $InstallerAppRunning == 0
            ${ExitDo}
        ${EndIf}
        IntOp $1 $1 + 1
    ${LoopWhile} $1 < 17
    done:
FunctionEnd

; Last-chance guard on the install page: the welcome page already handled it, so reaching here
; with a running copy means it was started in between.
Function InstallerCheckAppRunning
    Call InstallerProbeAppRunning
    ${If} $InstallerAppRunning == 0
        Return
    ${EndIf}
    ${If} $InstallerAppRunning < 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_UI_ERROR)" /SD IDOK
        SetErrorLevel 2
        Quit
    ${EndIf}
    Call InstallerConfirmStopApp
    ${If} $InstallerAppRunning != 0
        SetErrorLevel 2
        Quit
    ${EndIf}
FunctionEnd

Function InstallerFinish
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerFinishProgress(p $InstallerProgressWindow) i.r0 ?c'
    ${If} $0 == 0
        Quit
    ${EndIf}
    System::Call 'user32::DestroyWindow(p $InstallerProgressWindow)'
    StrCpy $InstallerPhase "success"
    Call InstallerCreate
FunctionEnd
