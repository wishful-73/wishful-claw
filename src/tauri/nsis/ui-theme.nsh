; Figma logical pixels, independent of the Windows display scale.
; T-322: layout copied 1:1 from the deepseek-harness installer (apps/desktop/installer/theme.nsh),
; which is what stopped the page from looking empty under the wordmark.
; T-323: the 600x600 square read as too tall, so the canvas is 600x540 and every block moved up
; 64px; the brand lockup, path row, notice row and button now sit as one centred column.
!define INSTALLER_WINDOW_WIDTH 600
!define INSTALLER_WINDOW_HEIGHT 540
!define INSTALLER_BRAND_Y 110
; T-325: 158, not 196. The tagline used to be painted inside the brand bitmap, so the block had
; to reserve room for it. Now that each page owns its own line, the block ends at the wordmark
; and the tagline label sits BELOW it -- a label inside the bitmap rect is covered by the
; bitmap's static control and never appears.
!define INSTALLER_BRAND_HEIGHT 158
!define INSTALLER_TAGLINE_Y 276
!define INSTALLER_TAGLINE_HEIGHT 22
!define INSTALLER_BUTTON_X 240
!define INSTALLER_BUTTON_Y 452
!define INSTALLER_BUTTON_WIDTH 120
!define INSTALLER_BUTTON_HEIGHT 44
!define INSTALLER_BUTTON_DIAMETER 20
!define INSTALLER_PROGRESS_X 64
!define INSTALLER_PROGRESS_Y 396
!define INSTALLER_PROGRESS_WIDTH 472
!define INSTALLER_PROGRESS_HEIGHT 6
!define INSTALLER_PROGRESS_DIAMETER 4
!define INSTALLER_STATUS_Y 404
!define INSTALLER_STATUS_HEIGHT 22
!define INSTALLER_PATH_X 64
!define INSTALLER_PATH_Y 350
!define INSTALLER_PATH_WIDTH 384
!define INSTALLER_PATH_HEIGHT 44
; The edit control is borderless and sits inside the rounded fill, so this inset is the only
; padding between the field edge and the first glyph.
!define INSTALLER_PATH_INSET 14
!define INSTALLER_CHANGE_X 456
!define INSTALLER_CHANGE_WIDTH 80
; Launch checkbox row: text width plus the 42px box, centred on the window.
!define INSTALLER_LAUNCH_Y 402
!define INSTALLER_LAUNCH_HEIGHT 32
!define INSTALLER_LAUNCH_BOX 42
!define INSTALLER_FONT "Microsoft YaHei UI"
!define INSTALLER_BUTTON_FONT_SIZE 16
!define INSTALLER_STATUS_FONT_SIZE 14
; GDI+ ARGB values; GDI text uses COLORREF below.
; WishfulClaw brand: orange #EA580C, ink #1B1E24, border #E4E7EC.
!define INSTALLER_PRIMARY 0xFFEA580C
!define INSTALLER_PRIMARY_HOVER 0xFFF97316
!define INSTALLER_PRIMARY_PRESSED 0xFFC2410C
!define INSTALLER_CONTROL_HOVER 0xFFEEF0F2
!define INSTALLER_TRACK_COLOR 0xFFE9ECF2
; T-323: the path field is a borderless filled pill, not an outlined box.
!define INSTALLER_FIELD 0xFFF2F4F7
!define INSTALLER_FIELD_DARK 0xFF212125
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
Var InstallerPrimaryText
Var InstallerField

; SetCtlColors accepts only compile-time colors; choose between the two native palettes.
; T-323: the path edit shares the field fill instead of the page background, so it is painted
; separately by InstallerFieldColors.
!macro InstallerControlColors HANDLE
    ${If} $InstallerTheme == "dark"
        SetCtlColors ${HANDLE} FFFFFF 151517
    ${Else}
        SetCtlColors ${HANDLE} 0F1115 FFFFFF
    ${EndIf}
!macroend

!macro InstallerFieldColors HANDLE
    ${If} $InstallerTheme == "dark"
        SetCtlColors ${HANDLE} FFFFFF 212125
    ${Else}
        SetCtlColors ${HANDLE} 0F1115 F2F4F7
    ${EndIf}
!macroend

; T-325: the per-page tagline is subordinate copy, so it gets the muted ink instead of the
; page ink. SetCtlColors needs compile-time colours, hence a third macro rather than a var.
!macro InstallerTaglineColors HANDLE
    ${If} $InstallerTheme == "dark"
        SetCtlColors ${HANDLE} A1A1AA 151517
    ${Else}
        SetCtlColors ${HANDLE} 6B7280 FFFFFF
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
        StrCpy $InstallerPrimaryText 0x1673F9
        StrCpy $InstallerField ${INSTALLER_FIELD_DARK}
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
        StrCpy $InstallerPrimaryText ${INSTALLER_PRIMARY_COLORREF}
        StrCpy $InstallerField ${INSTALLER_FIELD}
    ${EndIf}
FunctionEnd
