@echo off
call "C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars32.bat" >nul
if errorlevel 1 exit /b %errorlevel%
cl /nologo /LD /MT /O1 /W4 /WX /EHsc "D:\claw\wishful-claw\src\tauri\nsis\ui\window-frame.cpp" /Fo"D:\claw\wishful-claw\src\tauri\nsis\ui\build\window-frame.obj" /link /OUT:"D:\claw\wishful-claw\src\tauri\nsis\ui\build\window-frame.dll" /IMPLIB:"D:\claw\wishful-claw\src\tauri\nsis\ui\build\window-frame.lib" user32.lib comctl32.lib dwmapi.lib gdiplus.lib ole32.lib shell32.lib uuid.lib advapi32.lib
