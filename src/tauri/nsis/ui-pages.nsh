; Native welcome and finish pages for the electron-builder installer.
!ifndef HARNESS_INSTALLER_UI
!define HARNESS_INSTALLER_UI
!define WM_NOTIFY_OUTER_NEXT 0x408

Var InstallerDialog
Var InstallerPhase
Var InstallerDpi
Var InstallerAppRunning
; T-377: the run-while-installing question is asked at most once; the install page's guard reuses
; the answer instead of dropping a second message box on top.
Var InstallerStopConfirmed
Var InstallerNoticeText
Var InstallerImage
Var InstallerButton
Var InstallerStatus
Var InstallerFont
Var InstallerSmallFont
Var InstallerTagline
Var InstallerEdit
Var InstallerEditFrame
Var InstallerBrowse
Var InstallerLaunch
!include "${__FILEDIR__}\ui-path.nsh"
!include "${__FILEDIR__}\ui-drawing.nsh"

; All layout values are 96-DPI logical pixels.
!macro InstallerPlace HWND X Y W H
    System::Call 'kernel32::MulDiv(i ${X}, i $InstallerDpi, i 96) i.r0'
    System::Call 'kernel32::MulDiv(i ${Y}, i $InstallerDpi, i 96) i.r1'
    System::Call 'kernel32::MulDiv(i ${W}, i $InstallerDpi, i 96) i.r2'
    System::Call 'kernel32::MulDiv(i ${H}, i $InstallerDpi, i 96) i.r3'
    System::Call 'user32::MoveWindow(p ${HWND}, i r0, i r1, i r2, i r3, i 1)'
!macroend

Function InstallerCreate
    nsDialogs::Create 1018
    Pop $InstallerDialog
    ${If} $InstallerDialog == error
        Abort
    ${EndIf}
    !insertmacro InstallerPlace $InstallerDialog 0 0 ${INSTALLER_WINDOW_WIDTH} ${INSTALLER_WINDOW_HEIGHT}
    ; Everything here is absolutely positioned. At 150% DPI the NsDialogs page ends up a
    ; few pixels taller than the client area, which pops a scrollbar rail along the right
    ; edge as a stray grey line. Drop both scroll styles instead of letting it scroll.
    System::Call 'user32::GetWindowLongW(p $InstallerDialog, i -16) i.r0'
    IntOp $0 $0 & 0xFFCFFFFF ; ~WS_HSCROLL | ~WS_VSCROLL
    System::Call 'user32::SetWindowLongW(p $InstallerDialog, i -16, i r0)'
    !insertmacro InstallerControlColors $HWNDPARENT
    !insertmacro InstallerControlColors $InstallerDialog
    !insertmacro InstallerPixelFont $InstallerFont ${INSTALLER_BUTTON_FONT_SIZE} 500
    !insertmacro InstallerPixelFont $InstallerSmallFont ${INSTALLER_STATUS_FONT_SIZE} 400
    System::Call '*(i 1, p 0, i 0, i 0) p.r0'
    System::Call 'gdiplus::GdiplusStartup(*p .r1, p r0, p 0) i.r2'
    StrCpy $InstallerGdiToken $1
    System::Free $0
    ${If} $2 != 0
        MessageBox MB_OK|MB_ICONSTOP "$(INSTALLER_UI_ERROR)"
        SetErrorLevel 2
        Quit
    ${EndIf}

    ${NSD_CreateLabel} 0 0 0 0 ""
    Pop $4
    ; T-328: the minimise button is gone. An installer is a one-shot eight-second flow, so
    ; minimising only hid the window and made people think it had finished. The hotzone now
    ; runs right up to the close button, so the empty strip still drags.
    !insertmacro InstallerPlace $4 0 0 548 48
    ${NSD_AddStyle} $4 ${SS_NOTIFY}
    ${NSD_OnClick} $4 InstallerDrag
    !insertmacro InstallerControlColors $4
    ${NSD_CreateButton} 0 0 0 0 "×"
    Pop $4
    !insertmacro InstallerPlace $4 548 8 40 32
    ${NSD_OnClick} $4 InstallerClose
    ${NSD_OnNotify} $4 InstallerPaintButton

    ${NSD_CreateBitmap} 0 0 0 0 ""
    Pop $4
    !insertmacro InstallerPlace $4 0 ${INSTALLER_BRAND_Y} ${INSTALLER_WINDOW_WIDTH} ${INSTALLER_BRAND_HEIGHT}
    ; Always hand NSIS the 2x artwork; the scaled copy below is what actually gets shown.
    StrCpy $5 "brand-2x"
    ${If} $InstallerTheme == "dark"
        StrCpy $5 "brand-dark-2x"
    ${EndIf}
    ; T-322: the wordmark and tagline live inside the brand bitmap again, the way
    ; deepseek-harness does it, so the 196px block reads as one centred object instead of
    ; a small mark with oversized labels stacked under it.
    ; T-323: NSD_SetStretchedImage hands the bitmap to a stock SS_BITMAP control, which
    ; scales it with COLORONCOLOR (nearest neighbour) -- that is why the wordmark on the
    ; welcome and finish pages looked blurry while the progress page (GDI+ bicubic) was
    ; crisp. Resample to the exact device size once, then blit 1:1.
    StrCpy $6 0
    ${If} $InstallerTheme == "dark"
        StrCpy $6 1
    ${EndIf}
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerScaleBrand(w "$PLUGINSDIR\$5.bmp", w "$PLUGINSDIR\brand-fit.bmp", i ${INSTALLER_WINDOW_WIDTH}, i ${INSTALLER_BRAND_HEIGHT}, i $InstallerDpi, i r6) ?c'
    ${NSD_SetImage} $4 "$PLUGINSDIR\brand-fit.bmp" $InstallerImage

    ; T-325: the tagline is its own label so welcome and finish can say different things.
    ; It sits BELOW the brand block on purpose: the block is a stock SS_BITMAP static covering
    ; its whole rect, and a label placed inside that rect is painted but never seen.
    ${NSD_CreateLabel} 0 0 0 0 ""
    Pop $InstallerTagline
    !insertmacro InstallerPlace $InstallerTagline 48 ${INSTALLER_TAGLINE_Y} 504 ${INSTALLER_TAGLINE_HEIGHT}
    ${NSD_AddStyle} $InstallerTagline ${SS_CENTER}|${SS_CENTERIMAGE}
    SendMessage $InstallerTagline ${WM_SETFONT} $InstallerSmallFont 1
    !insertmacro InstallerTaglineColors $InstallerTagline

    ${NSD_CreateLabel} 0 0 0 0 ""
    Pop $InstallerStatus
    !insertmacro InstallerPlace $InstallerStatus 48 ${INSTALLER_STATUS_Y} 504 ${INSTALLER_STATUS_HEIGHT}
    ${NSD_AddStyle} $InstallerStatus ${SS_CENTER}|${SS_CENTERIMAGE}
    SendMessage $InstallerStatus ${WM_SETFONT} $InstallerSmallFont 1
    !insertmacro InstallerControlColors $InstallerStatus

    ${NSD_CreateBitmap} 0 0 0 0 ""
    Pop $InstallerEditFrame
    !insertmacro InstallerPlace $InstallerEditFrame ${INSTALLER_PATH_X} ${INSTALLER_PATH_Y} ${INSTALLER_PATH_WIDTH} ${INSTALLER_PATH_HEIGHT}
    Call InstallerDrawEditFrame
    ${NSD_CreateText} 0 0 0 0 "$InstallerPath"
    Pop $InstallerEdit
    System::Call 'user32::GetWindowLongW(p $InstallerEdit, i -16) i.r0'
    IntOp $0 $0 & 0xFF7FFFFF
    System::Call 'user32::SetWindowLongW(p $InstallerEdit, i -16, i r0)'
    System::Call 'user32::GetWindowLongW(p $InstallerEdit, i -20) i.r0'
    IntOp $0 $0 & 0xFFFFFDFF
    System::Call 'user32::SetWindowLongW(p $InstallerEdit, i -20, i r0)'
    SendMessage $InstallerEdit ${WM_SETFONT} $InstallerSmallFont 1
    ; A borderless single-line edit sits inside a separate padded frame.
    System::Call 'user32::GetDC(p $InstallerEdit) p.r4'
    System::Call 'gdi32::SelectObject(p r4, p $InstallerSmallFont) p.r5'
    System::Alloc 60
    Pop $6
    System::Call 'gdi32::GetTextMetricsW(p r4, p r6)'
    System::Call '*$6(i .r7)'
    System::Free $6
    System::Call 'gdi32::SelectObject(p r4, p r5)'
    System::Call 'user32::ReleaseDC(p $InstallerEdit, p r4)'
    ; System.dll takes literals, not arithmetic: resolve the padded box into registers first.
    StrCpy $8 ${INSTALLER_PATH_X}
    IntOp $8 $8 + ${INSTALLER_PATH_INSET}
    StrCpy $9 ${INSTALLER_PATH_WIDTH}
    IntOp $9 $9 - ${INSTALLER_PATH_INSET}
    IntOp $9 $9 - ${INSTALLER_PATH_INSET}
    System::Call 'kernel32::MulDiv(i r8, i $InstallerDpi, i 96) i.r0'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_PATH_Y}, i $InstallerDpi, i 96) i.r1'
    System::Call 'kernel32::MulDiv(i r9, i $InstallerDpi, i 96) i.r2'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_PATH_HEIGHT}, i $InstallerDpi, i 96) i.r3'
    IntOp $3 $3 - $7
    IntOp $3 $3 / 2
    IntOp $1 $1 + $3
    System::Call 'user32::MoveWindow(p $InstallerEdit, i r0, i r1, i r2, i r7, i 1)'
    System::Call 'user32::SetWindowPos(p $InstallerEdit, p 0, i 0, i 0, i 0, i 0, i 0x33)'
    SendMessage $InstallerEdit ${EM_SETLIMITTEXT} 180 0
    !insertmacro InstallerFieldColors $InstallerEdit
    ; SetCtlColors only changes the text/background brushes for painting; the edit erases
    ; itself with a brush it cached at creation, so the fill has to be set separately or the
    ; first keystroke paints a white stripe inside the grey pill.
    ${If} $InstallerTheme == "dark"
        SendMessage $InstallerEdit ${EM_SETBKGNDCOLOR} 0 0x252521
    ${Else}
        SendMessage $InstallerEdit ${EM_SETBKGNDCOLOR} 0 0xF7F4F2
    ${EndIf}
    ${NSD_OnChange} $InstallerEdit InstallerPathChanged
    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_CHANGE_PATH)"
    Pop $InstallerBrowse
    !insertmacro InstallerPlace $InstallerBrowse ${INSTALLER_CHANGE_X} ${INSTALLER_PATH_Y} ${INSTALLER_CHANGE_WIDTH} ${INSTALLER_PATH_HEIGHT}
    SendMessage $InstallerBrowse ${WM_SETFONT} $InstallerSmallFont 1
    ${NSD_OnClick} $InstallerBrowse InstallerBrowsePath
    ${NSD_OnNotify} $InstallerBrowse InstallerPaintButton
    ${NSD_CreateCheckbox} 0 0 0 0 "$(INSTALLER_LAUNCH)"
    Pop $InstallerLaunch
    SendMessage $InstallerLaunch ${WM_SETFONT} $InstallerSmallFont 1
    System::Call 'user32::GetDC(p $InstallerLaunch) p.r4'
    System::Call 'gdi32::SelectObject(p r4, p $InstallerSmallFont) p.r5'
    StrLen $0 "$(INSTALLER_LAUNCH)"
    System::Alloc 8
    Pop $6
    System::Call 'gdi32::GetTextExtentPoint32W(p r4, w "$(INSTALLER_LAUNCH)", i r0, p r6)'
    System::Call '*$6(i .r7)'
    System::Free $6
    System::Call 'gdi32::SelectObject(p r4, p r5)'
    System::Call 'user32::ReleaseDC(p $InstallerLaunch, p r4)'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_LAUNCH_BOX}, i $InstallerDpi, i 96) i.r2'
    IntOp $2 $2 + $7
    ; Centre on the physical width: $2 above is already device pixels, so subtracting the
    ; logical constant put the row off-centre at 125% and above.
    System::Call 'kernel32::MulDiv(i ${INSTALLER_WINDOW_WIDTH}, i $InstallerDpi, i 96) i.R0'
    IntOp $0 $R0 - $2
    IntOp $0 $0 / 2
    System::Call 'kernel32::MulDiv(i ${INSTALLER_LAUNCH_Y}, i $InstallerDpi, i 96) i.r1'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_LAUNCH_HEIGHT}, i $InstallerDpi, i 96) i.r3'
    System::Call 'user32::MoveWindow(p $InstallerLaunch, i r0, i r1, i r2, i r3, i 1)'
    !insertmacro InstallerControlColors $InstallerLaunch
    ${NSD_OnNotify} $InstallerLaunch InstallerPaintCheckbox
    ${NSD_Check} $InstallerLaunch

    ${NSD_CreateButton} 0 0 0 0 "$(INSTALLER_INSTALL)"
    Pop $InstallerButton
    !insertmacro InstallerPlace $InstallerButton ${INSTALLER_BUTTON_X} ${INSTALLER_BUTTON_Y} ${INSTALLER_BUTTON_WIDTH} ${INSTALLER_BUTTON_HEIGHT}
    SendMessage $InstallerButton ${WM_SETFONT} $InstallerFont 1
    ${NSD_OnClick} $InstallerButton InstallerStart
    ${NSD_OnNotify} $InstallerButton InstallerPaintButton
    Call InstallerRender
    System::Call 'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.Ready", p 1)'
    ShowWindow $InstallerDialog 5
    ShowWindow $HWNDPARENT 5
    ${If} $InstallerPhase == "welcome"
        ; Surface a running copy on the very first page, not on the progress page.
        Call InstallerProbeAppRunning
        ${If} $InstallerAppRunning != 0
            Call InstallerShowRunningNotice
        ${EndIf}
        System::Call '$PLUGINSDIR\window-frame.dll::InstallerPresentWelcome(p $HWNDPARENT) i.r0 ?c'
    ${EndIf}
    nsDialogs::Show
    ${NSD_KillTimer} InstallerValidateEditedPath
    ${NSD_FreeImage} $InstallerImage
    ${NSD_FreeImage} $InstallerEditFrameBitmap
    System::Call 'gdiplus::GdiplusShutdown(p $InstallerGdiToken)'
    System::Call 'gdi32::DeleteObject(p $InstallerFont)'
    System::Call 'gdi32::DeleteObject(p $InstallerSmallFont)'
FunctionEnd

Function InstallerRender
    ShowWindow $InstallerEdit 0
    ShowWindow $InstallerEditFrame 0
    ShowWindow $InstallerBrowse 0
    ShowWindow $InstallerLaunch 0
    ShowWindow $InstallerStatus 0
    ; T-325: one line per page. The wizard only ever renders "welcome" and "success"; the
    ; progress page draws its own caption inside window-frame.dll.
    ${If} $InstallerPhase == "success"
        ${NSD_SetText} $InstallerTagline "$(INSTALLER_TAGLINE_FINISH)"
    ${Else}
        ${NSD_SetText} $InstallerTagline "$(INSTALLER_TAGLINE_WELCOME)"
    ${EndIf}
    ${If} $InstallerPhase == "success"
        ${NSD_SetText} $InstallerButton "$(INSTALLER_FINISH)"
        ShowWindow $InstallerLaunch 5
    ${Else}
        ${NSD_SetText} $InstallerButton "$(INSTALLER_INSTALL)"
        ; The install path is editable up front. It used to hide behind a
        ; "choose install location" button, which read as a required first step.
        ShowWindow $InstallerEditFrame 5
        ShowWindow $InstallerEdit 5
        ShowWindow $InstallerBrowse 5
    ${EndIf}
FunctionEnd

; The status label doubles as the only error surface on the welcome page, so a blocked
; install explains itself in place instead of dropping a native message box on top.
Function InstallerShowNotice
    ${NSD_SetText} $InstallerStatus "$InstallerNoticeText"
    !insertmacro InstallerPlace $InstallerStatus 48 ${INSTALLER_STATUS_Y} 504 ${INSTALLER_STATUS_HEIGHT}
    ShowWindow $InstallerStatus 5
FunctionEnd

Function InstallerShowRunningNotice
    ${If} $InstallerAppRunning < 0
        StrCpy $InstallerNoticeText "$(INSTALLER_UI_ERROR)"
    ${Else}
        StrCpy $InstallerNoticeText "$(INSTALLER_RUNNING)"
    ${EndIf}
    Call InstallerShowNotice
FunctionEnd

Function InstallerStart
    Pop $0
    SendMessage $HWNDPARENT ${WM_NOTIFY_OUTER_NEXT} 1 0
FunctionEnd

; Page leave callbacks also run when Enter activates NSIS's hidden default button.
Function InstallerWelcomeLeave
    ${NSD_GetText} $InstallerEdit $InstallerPath
    Call InstallerPreflight
    ${If} $InstallerError != ""
        StrCpy $InstallerNoticeText "$InstallerError"
        Call InstallerShowNotice
        Abort
    ${EndIf}
    ; Re-probe here so a copy started after the page opened still gets handled instead of
    ; failing on top of locked files.
    Call InstallerProbeAppRunning
    ${If} $InstallerAppRunning != 0
        Call InstallerConfirmStopApp
        ${If} $InstallerAppRunning != 0
            Call InstallerShowRunningNotice
            Abort
        ${EndIf}
    ${EndIf}
FunctionEnd

Function InstallerFinishLeave
    ${NSD_GetState} $InstallerLaunch $0
    HideWindow
    ${If} $0 == ${BST_CHECKED}
        ; Tauri bundles per-user (installMode=currentUser), so this process already runs at
        ; the user's integrity level and can start the app directly. The electron-builder
        ; UAC / StdUtils.ExecShellAsUser branch and the ${isUpdated} flag do not apply.
        ClearErrors
        Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
        ${If} ${Errors}
            ShowWindow $HWNDPARENT 5
            MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_LAUNCH_FAILED)"
            Abort
        ${EndIf}
    ${EndIf}
FunctionEnd

Function InstallerPathChanged
    Pop $0
    ${NSD_CreateTimer} InstallerValidateEditedPath 450
FunctionEnd

Function InstallerValidateEditedPath
    ${NSD_KillTimer} InstallerValidateEditedPath
    ${If} $InstallerPhase != "welcome"
        Return
    ${EndIf}
    ${NSD_GetText} $InstallerEdit $InstallerPath
    Call InstallerValidatePath
    ${NSD_SetText} $InstallerStatus "$InstallerError"
    !insertmacro InstallerPlace $InstallerStatus 48 ${INSTALLER_STATUS_Y} 504 ${INSTALLER_STATUS_HEIGHT}
    ShowWindow $InstallerStatus 5
FunctionEnd

Function InstallerBrowsePath
    Pop $0
    nsDialogs::SelectFolderDialog "$(INSTALLER_CHOOSE_PATH)" "$InstallerPath"
    Pop $0
    ${If} $0 != "error"
        ${NSD_SetText} $InstallerEdit "$0"
        Call InstallerValidateEditedPath
    ${EndIf}
FunctionEnd

Function InstallerDrag
    Pop $0
    System::Call 'user32::ReleaseCapture()'
    SendMessage $HWNDPARENT ${WM_NCLBUTTONDOWN} 2 0
FunctionEnd

; NM_CUSTOMDRAW keeps native button focus, keyboard input and accessible text.
; This NMCUSTOMDRAW layout is for the x86 NSIS stub, including on x64 Windows.
Function InstallerPaintButton
    Pop $R0
    Pop $R1
    Pop $R2
    ${If} $R1 != -12
        Return
    ${EndIf}
    System::Call '*$R2(p, p, i, i .R3, p .R4, i .R5, i .R6, i .R7, i .R8, p, i .R9)'
    ${If} $R3 != 1
        Return
    ${EndIf}
    System::Call 'gdi32::SaveDC(p R4)'
    System::Alloc 16
    Pop $R2
    System::Call 'user32::GetClientRect(p R0, p R2)'
    System::Call 'gdi32::CreateSolidBrush(i $InstallerBgColorref) p.R3'
    System::Call 'user32::FillRect(p R4, p R2, p R3)'
    System::Call 'gdi32::DeleteObject(p R3)'
    StrCpy $R3 $InstallerBgArgb
    ${If} $R0 == $InstallerButton
        StrCpy $R3 $InstallerPrimary
        IntOp $R1 $R9 & 64
        ${If} $R1 != 0
            StrCpy $R3 $InstallerPrimaryHover
        ${EndIf}
        IntOp $R1 $R9 & 1
        ${If} $R1 != 0
            StrCpy $R3 $InstallerPrimaryPressed
        ${EndIf}
    ${Else}
        IntOp $R1 $R9 & 65
        ${If} $R1 != 0
            StrCpy $R3 $InstallerControlHover
        ${EndIf}
    ${EndIf}
    System::Call 'gdiplus::GdipCreateSolidFill(i R3, *p .R1)'
    System::Call 'gdiplus::GdipCreateFromHDC(p R4, *p .R5)'
    System::Call 'gdiplus::GdipSetSmoothingMode(p R5, i 4)'
    System::Call 'gdiplus::GdipSetPixelOffsetMode(p R5, i 4)'
    System::Call 'kernel32::MulDiv(i ${INSTALLER_BUTTON_DIAMETER}, i $InstallerDpi, i 96) i.R3'
    ${If} $R0 == $InstallerBrowse
        System::Call 'kernel32::MulDiv(i 12, i $InstallerDpi, i 96) i.R3'
    ${EndIf}
    !insertmacro InstallerRoundPath $R6 $R7 $R8 $R3
    System::Call 'gdiplus::GdipFillPath(p R5, p R1, p R6)'
    System::Call 'gdiplus::GdipDeletePath(p R6)'
    System::Call 'gdiplus::GdipDeleteGraphics(p R5)'
    System::Call 'gdiplus::GdipDeleteBrush(p R1)'
    System::Call 'gdi32::SetBkMode(p R4, i 1)'
    ${If} $R0 == $InstallerButton
        System::Call 'gdi32::SetTextColor(p R4, i $InstallerButtonText)'
    ${ElseIf} $R0 == $InstallerBrowse
        ; A text link, not a boxed secondary button: the accent ink is the affordance.
        System::Call 'gdi32::SetTextColor(p R4, i $InstallerPrimaryText)'
    ${Else}
        System::Call 'gdi32::SetTextColor(p R4, i $InstallerTextColorref)'
    ${EndIf}
    System::Call 'gdi32::SelectObject(p R4, p $InstallerFont)'
    ${If} $R0 == $InstallerBrowse
        System::Call 'gdi32::SelectObject(p R4, p $InstallerSmallFont)'
    ${EndIf}
    ${NSD_GetText} $R0 $R3
    System::Call 'user32::DrawTextW(p R4, w R3, i -1, p R2, i 0x25)'
    IntOp $R9 $R9 & 16
    ${If} $R9 != 0
        System::Call 'user32::InflateRect(p R2, i -4, i -4)'
        System::Call 'user32::DrawFocusRect(p R4, p R2)'
    ${EndIf}
    System::Call 'gdi32::RestoreDC(p R4, i -1)'
    System::Free $R2
    ${NSD_Return} 4
FunctionEnd

Function InstallerClose
    Pop $0
    System::Call 'user32::PostMessageW(p $HWNDPARENT, i ${WM_CLOSE}, p 0, p 0)'
FunctionEnd
!endif
