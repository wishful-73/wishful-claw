@echo off
cd /d D:\claw\wishful-claw\experiments\tauri-shell
cargo build --release > .release.out 2> .release.err
echo EXITCODE=%ERRORLEVEL% >> .release.out
