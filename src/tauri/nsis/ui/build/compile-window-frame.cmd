@echo off
rem 手工重编 window-frame.dll 的最短路径。正式入口是 build-window-frame.ps1（它自己找 vcvars），
rem 这里留一份可直接双击的等价命令。
rem
rem 不留机器绝对路径：源码与产物一律相对 %~dp0，工具链用 vswhere 现查 —— 换机器、
rem 换 VS 版本都不用改这一行，也不会把某个人的安装目录带进仓库。
setlocal
set "UI=%~dp0.."
set "HERE=%~dp0"

if not defined VCToolsInstallDir (
  set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
  if not exist "%VSWHERE%" (
    echo [window-frame] 找不到 vswhere，请先装 Visual Studio Build Tools 的 C++ 工作负载。 1>&2
    exit /b 1
  )
  for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
  if not defined VSDIR (
    echo [window-frame] vswhere 没找到带 C++ 工具的 VS 安装。 1>&2
    exit /b 1
  )
  call "%VSDIR%\VC\Auxiliary\Build\vcvars32.bat" >nul
  if errorlevel 1 exit /b %errorlevel%
)

cl /nologo /LD /MT /O1 /W4 /WX /EHsc "%UI%\window-frame.cpp" /Fo"%HERE%window-frame.obj" /link /OUT:"%HERE%window-frame.dll" /IMPLIB:"%HERE%window-frame.lib" user32.lib comctl32.lib dwmapi.lib gdiplus.lib ole32.lib shell32.lib uuid.lib advapi32.lib
