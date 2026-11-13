# Generates the installer branding bitmaps (T-310).
#
# Why PowerShell instead of node: NSIS only accepts 24-bit uncompressed BMP, and we need
# Chinese text drawn with anti-aliasing. Hand-writing a BMP in node can only do flat colour
# blocks. System.Drawing ships with Windows, so this needs zero npm dependencies.
#
# Why the copy lives in branding-text.json: Windows PowerShell 5.1 reads a BOM-less UTF-8
# script as GBK, which mangles every CJK character and breaks quote pairing. This file stays
# pure ASCII; all Chinese text is loaded from JSON with an explicit -Encoding UTF8.
#
# Usage (from repo root):
#   powershell -ExecutionPolicy Bypass -File src/tauri/nsis/branding/make-branding.ps1
#
# Output: header.bmp (150x57, MUI_HEADERIMAGE_BITMAP), sidebar.bmp (164x314, finish page).
#
# Colours are the values measured off the website (T-310 section 1):
#   brand #EA580C, ink #1B1E24, muted #6B7280, border #E4E7EC, surface #F7F8FA.
#
# Sizes are MUI2 hard requirements: header 150x57, welcome/finish 164x314.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$text = Get-Content (Join-Path $here 'branding-text.json') -Encoding UTF8 -Raw | ConvertFrom-Json

$Brand   = [System.Drawing.Color]::FromArgb(234, 88, 12)
$Ink     = [System.Drawing.Color]::FromArgb(27, 30, 36)
$Muted   = [System.Drawing.Color]::FromArgb(107, 114, 128)
$Border  = [System.Drawing.Color]::FromArgb(228, 231, 236)
$White   = [System.Drawing.Color]::White

function New-Canvas([int]$width, [int]$height) {
    # Format24bppRgb is mandatory: a 32bpp BMP with alpha is rejected by makensis.
    return New-Object System.Drawing.Bitmap $width, $height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
}

function Get-Graphics([System.Drawing.Bitmap]$bitmap) {
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode     = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    return $g
}

function New-Font([string]$name, [single]$size, [bool]$bold) {
    $style = if ($bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
    return New-Object System.Drawing.Font $name, $size, $style, ([System.Drawing.GraphicsUnit]::Pixel)
}

function New-Brush([System.Drawing.Color]$color) {
    return New-Object System.Drawing.SolidBrush $color
}

# ---- header.bmp: the strip along the top of every page (150x57) ----
# A 3px brand bar on the left, everything else white: section 1.2 asks for a small accent
# area, not a wall of orange.
$header = New-Canvas 150 57
$g = Get-Graphics $header
$g.Clear($White)
$g.FillRectangle((New-Brush $Brand), 8, 0, 3, 57)
$g.DrawString($text.headerTitle, (New-Font 'Microsoft YaHei UI' 14 $true), (New-Brush $Ink), 18, 14)
$g.DrawString($text.headerSubtitle, (New-Font 'Microsoft YaHei UI' 10 $false), (New-Brush $Muted), 19, 33)
$g.Dispose()
$header.Save((Join-Path $here 'header.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
$header.Dispose()

# ---- sidebar.bmp: large image on the finish page (164x314) ----
# T-301 removed the welcome page, so this image only ever appears when the install is done.
$sidebar = New-Canvas 164 314
$g = Get-Graphics $sidebar
$g.Clear($White)

$g.FillRectangle((New-Brush $Brand), 0, 0, 164, 5)

$g.DrawString($text.sidebarTitle1, (New-Font 'Microsoft YaHei UI' 26 $true), (New-Brush $Ink), 24, 120)
$g.DrawString($text.sidebarTitle2, (New-Font 'Microsoft YaHei UI' 26 $true), (New-Brush $Brand), 24, 152)
$g.DrawString($text.sidebarSubtitle, (New-Font 'Microsoft YaHei UI' 12 $false), (New-Brush $Muted), 25, 196)

$g.FillRectangle((New-Brush $Border), 24, 254, 116, 1)
$g.DrawString($text.sidebarFooter, (New-Font 'Microsoft YaHei UI' 11 $false), (New-Brush $Muted), 25, 266)

$g.Dispose()
$sidebar.Save((Join-Path $here 'sidebar.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
$sidebar.Dispose()

Write-Host ("Generated: " + (Join-Path $here 'header.bmp') + " / sidebar.bmp")
