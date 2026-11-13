; Figma logical pixels, independent of the Windows display scale.
; 600x500 keeps the logo, the wordmark, the path row and the primary button inside one
; without the dead band the 600x600 draft had under the wordmark.
!define INSTALLER_WINDOW_WIDTH 600
!define INSTALLER_WINDOW_HEIGHT 500
!define INSTALLER_BRAND_Y 88
!define INSTALLER_BRAND_HEIGHT 56
!define INSTALLER_TITLE_Y 152
!define INSTALLER_TITLE_HEIGHT 34
!define INSTALLER_SUBTITLE_Y 190
!define INSTALLER_SUBTITLE_HEIGHT 22
!define INSTALLER_BUTTON_X 240
!define INSTALLER_BUTTON_Y 380
!define INSTALLER_BUTTON_WIDTH 120
!define INSTALLER_BUTTON_HEIGHT 44
!define INSTALLER_BUTTON_DIAMETER 20
!define INSTALLER_PROGRESS_X 64
!define INSTALLER_PROGRESS_Y 380
!define INSTALLER_PROGRESS_WIDTH 472
!define INSTALLER_PROGRESS_HEIGHT 6
!define INSTALLER_PROGRESS_DIAMETER 4
!define INSTALLER_STATUS_Y 338
!define INSTALLER_STATUS_HEIGHT 22
!define INSTALLER_PATH_X 64
!define INSTALLER_PATH_Y 292
!define INSTALLER_PATH_WIDTH 384
!define INSTALLER_PATH_HEIGHT 38
; The edit control is borderless and sits inside the rounded frame, so this inset is
; the only padding between the border and the first glyph.
!define INSTALLER_PATH_INSET 14
!define INSTALLER_CHANGE_X 452
!define INSTALLER_CHANGE_WIDTH 84
; Launch checkbox row: text width plus the 42px clock box, centred on the window.
!define INSTALLER_LAUNCH_Y 338
!define INSTALLER_LAUNCH_HEIGHT 32
!define INSTALLER_LAUNCH_BOX 42
!define INSTALLER_FONT "Microsoft YaHei UI"
!define INSTALLER_TITLE_FONT_SIZE 26
!define INSTALLER_SUBTITLE_FONT_SIZE 14
!define INSTALLER_BUTTON_FONT_SIZE 16
!define INSTALLER_STATUS_FONT_SIZE 14
; GDI+ ARGB values; GDI text uses COLORREF below.
; WishfulWork brand: orange #EA580C, ink #1B1E24, border #E4E7EC.
!define INSTALLER_PRIMARY 0xFFEA580C
!define INSTALLER_PRIMARY_HOVER 0xFFF97316
!define INSTALLER_PRIMARY_PRESSED 0xFFC2410C
!define INSTALLER_CONTROL_HOVER 0xFFEEF0F2
!define INSTALLER_TRACK_COLOR 0xFFE9ECF2
; Filled field tint. A white field on a white page reads as loose text, not an input.
!define INSTALLER_FIELD_ARGB 0xFFF2F4F7
!define INSTALLER_FIELD_DARK_ARGB 0xFF26262B
; COLORREF is 0x00BBGGRR, so ink #1B1E24 becomes 0x241E1B and the accent #EA580C
; becomes 0x0C58EA. Handing GDI the ARGB value swaps red and blue.
!define INSTALLER_TEXT_COLORREF 0x241E1B
!define INSTALLER_PRIMARY_COLORREF 0x0C58EA

Var InstallerTheme
Var InstallerBgHex
Var InstallerTextHex
Var InstallerBgArgb
Var InstallerBgColorref
Var InstallerTextColorref
Var InstallerPrimary
Var InstallerPrimaryHover
Var InstallerPrimaryPressed
Var InstallerControlHover
Var InstallerTrack
Var InstallerButtonText
Var InstallerBorder
Var InstallerField
Var InstallerPrimaryText

; SetCtlColors accepts only compile-time colors; choose between the two native palettes.
!macro InstallerControlColors HANDLE
    ${If} $InstallerTheme == "dark"
        SetCtlColors ${HANDLE} FFFFFF 151517
    ${Else}
        SetCtlColors ${HANDLE} 0F1115 FFFFFF
    ${EndIf}
!macroend

Function InstallerResolveTheme
    ${If} $InstallerTheme == "auto"
        ClearErrors
        ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "AppsUseLightTheme"
        ${If} ${Errors}
            StrCpy $0 1
        ${EndIf}
        ${If} $0 == 0
            StrCpy $InstallerTheme "dark"
        ${Else}
            StrCpy $InstallerTheme "light"
        ${EndIf}
    ${EndIf}
    ${If} $InstallerTheme == "dark"
        StrCpy $InstallerBgHex "151517"
        StrCpy $InstallerTextHex "FFFFFF"
        StrCpy $InstallerBgArgb 0xFF151517
        StrCpy $InstallerBgColorref 0x171515
        StrCpy $InstallerTextColorref 0xFFFFFF
        StrCpy $InstallerPrimary ${INSTALLER_PRIMARY}
        StrCpy $InstallerPrimaryHover ${INSTALLER_PRIMARY_HOVER}
        StrCpy $InstallerPrimaryPressed ${INSTALLER_PRIMARY_PRESSED}
        StrCpy $InstallerControlHover 0xFF303034
        StrCpy $InstallerTrack 0xFF61666B
        StrCpy $InstallerButtonText 0xFFFFFF
        StrCpy $InstallerBorder 0xFF61666B
        StrCpy $InstallerField 0xFF1F1F23
        StrCpy $InstallerPrimaryText 0x1673F9
    ${Else}
        StrCpy $InstallerBgHex "FFFFFF"
        StrCpy $InstallerTextHex "0F1115"
        StrCpy $InstallerBgArgb 0xFFFFFFFF
        StrCpy $InstallerBgColorref 0xFFFFFF
        StrCpy $InstallerTextColorref ${INSTALLER_TEXT_COLORREF}
        StrCpy $InstallerPrimary ${INSTALLER_PRIMARY}
        StrCpy $InstallerPrimaryHover ${INSTALLER_PRIMARY_HOVER}
        StrCpy $InstallerPrimaryPressed ${INSTALLER_PRIMARY_PRESSED}
        StrCpy $InstallerControlHover ${INSTALLER_CONTROL_HOVER}
        StrCpy $InstallerTrack ${INSTALLER_TRACK_COLOR}
        StrCpy $InstallerButtonText 0xFFFFFF
        StrCpy $InstallerBorder 0xFFBBC0C8
        StrCpy $InstallerField ${INSTALLER_FIELD_ARGB}
        StrCpy $InstallerPrimaryText ${INSTALLER_PRIMARY_COLORREF}
    ${EndIf}
FunctionEnd
