@echo off
cd /d D:\claw\wishful-claw\experiments\tauri-shell
target\debug\tauri-shell-probe.exe %* > .run.out 2> .run.err
