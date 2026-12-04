// Keeps the DWM frame and shadow while the NSIS page owns the entire client area.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define UNICODE
#include <windows.h>
#include <tlhelp32.h>
#include <objidl.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <gdiplus.h>
#include <new>
#include <algorithm>
#include "progress.h"
#include "extract.h"
#include "extract-report.h"
#include "uninstall-data.h"

using namespace Gdiplus;

// Saves the extraction failure report and, unless silent, presents its headline with a copy action.
// Returns 1 when the report file was written and 0 otherwise; the dialog outcome never fails the caller.
extern "C" __declspec(dllexport) int __cdecl InstallerReportExtractFailure(
    HWND parent, int code, LPCWSTR archive, LPCWSTR destination, LPCWSTR log, LPCWSTR reportPath, int show,
    LPCWSTR title, LPCWSTR heading, LPCWSTR hint, LPCWSTR copy, LPCWSTR expand, LPCWSTR collapse, LPCWSTR savedFormat, LPCWSTR unsaved, LPCWSTR copied) {
    try {
        const std::wstring output = extract_report::ReadOutput(log);
        const std::wstring report = extract_report::Compose(code, archive, destination, output,
            extract_report::Timestamp(), extract_report::WindowsVersion());
        const bool saved = extract_report::WriteUtf8(reportPath, report);
        if (show) {
            std::wstring footer = saved ? savedFormat : unsaved;
            const auto placeholder = footer.find(L"%s");
            if (saved && placeholder != std::wstring::npos) footer.replace(placeholder, 2, reportPath);
            const extract_report::DialogStrings strings{title, heading, copy, expand, collapse, footer.c_str(), copied};
            const std::wstring content = extract_report::Headline(code, output, archive) + L"\r\n\r\n" + hint;
            extract_report::Show(parent, content, extract_report::Excerpt(report), report, strings);
        }
        return saved ? 1 : 0;
    } catch (const std::bad_alloc&) {
        return 0;
    }
}

// Returns a Win32 error code; no cleanup request may traverse a linked root or touch the protected root.
extern "C" __declspec(dllexport) DWORD __cdecl UninstallRemoveData(LPCWSTR path, LPCWSTR installation, LPCWSTR protectedRoot) {
    return uninstall_data::Remove(path, installation, protectedRoot);
}

// Returns a Win32 error code; only ordinary empty directories strictly below the stop directory are removed.
extern "C" __declspec(dllexport) DWORD __cdecl UninstallRemoveEmptyParents(LPCWSTR path, LPCWSTR stop) {
    return uninstall_data::RemoveEmptyParents(path, stop);
}

// Match the affected executable, not another user's or directory's same-named application.
// Returns 0 while running, 1 when absent, and -1 if the process list cannot be read.
// Superseded by InstallerFindProcessUnder() (T-377): matching one executable missed the sidecar's
// node.exe. Kept exported -- nothing calls it any more, but removing an export is not this task.
extern "C" __declspec(dllexport) int __cdecl InstallerFindProcess(LPCWSTR executable) {
    WCHAR target[32768];
    DWORD length = GetLongPathNameW(executable, target, ARRAYSIZE(target));
    LPCWSTR expected = length > 0 && length < ARRAYSIZE(target) ? target : executable;
    LPCWSTR filename = wcsrchr(expected, L'\\');
    filename = filename ? filename + 1 : expected;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return -1;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    int result = 1;
    BOOL present = Process32FirstW(snapshot, &entry);
    while (present) {
        if (_wcsicmp(entry.szExeFile, filename) == 0) {
            HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
            if (process) {
                WCHAR path[32768];
                DWORD count = ARRAYSIZE(path);
                if (QueryFullProcessImageNameW(process, 0, path, &count) && _wcsicmp(path, expected) == 0) result = 0;
                CloseHandle(process);
                if (result == 0) break;
            }
        }
        present = Process32NextW(snapshot, &entry);
    }
    if (!present && GetLastError() != ERROR_NO_MORE_FILES) result = -1;
    CloseHandle(snapshot);
    return result;
}

// Resamples the 2x lockup to the exact device size before it reaches the installer pages.
// NSD_SetImage/NSD_SetStretchedImage hand the file to a stock SS_BITMAP control, which scales
// with COLORONCOLOR (nearest neighbour); at 150% that is what left the wordmark on the welcome
// and finish pages looking blurry while the GDI+ drawn progress page was crisp (T-323).
// The target is 24bpp so the blit needs no alpha handling.
extern "C" __declspec(dllexport) int __cdecl InstallerScaleBrand(
    LPCWSTR source, LPCWSTR destination, int width, int height, UINT dpi, BOOL dark) {
    GdiplusStartupInput startup;
    ULONG_PTR token = 0;
    if (GdiplusStartup(&token, &startup, nullptr) != Ok) return 0;
    int saved = 0;
    {
        Image image(source);
        if (image.GetLastStatus() == Ok) {
            const int pixels = MulDiv(width, static_cast<int>(dpi), 96);
            const int rows = MulDiv(height, static_cast<int>(dpi), 96);
            Bitmap target(pixels, rows, PixelFormat24bppRGB);
            if (target.GetLastStatus() == Ok) {
                Graphics graphics(&target);
                graphics.SetInterpolationMode(InterpolationModeHighQualityBicubic);
                graphics.SetPixelOffsetMode(PixelOffsetModeHighQuality);
                graphics.SetSmoothingMode(SmoothingModeHighQuality);
                graphics.Clear(dark ? Color(255, 21, 21, 23) : Color(255, 255, 255, 255));
                graphics.DrawImage(&image, Rect(0, 0, pixels, rows));
                static const CLSID kBmp = {0x557cf400, 0x1a04, 0x11d3,
                                           {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
                saved = target.Save(destination, &kBmp, nullptr) == Ok ? 1 : 0;
            }
        }
    }
    GdiplusShutdown(token);
    return saved;
}

// Terminates every running copy of the given executable. NSIS cannot do this itself, and the
// installer used to stop at "please quit from the tray" -- the user had to go do that and then
// start over (T-323). Returns the number of processes ended, or -1 when the process list or the
// executable path cannot be read.
// Superseded by InstallerStopProcessesUnder() (T-377) together with the finder above.
extern "C" __declspec(dllexport) int __cdecl InstallerStopProcess(LPCWSTR executable) {
    WCHAR target[32768];
    DWORD length = GetLongPathNameW(executable, target, ARRAYSIZE(target));
    LPCWSTR expected = length > 0 && length < ARRAYSIZE(target) ? target : executable;
    LPCWSTR filename = wcsrchr(expected, L'\\');
    filename = filename ? filename + 1 : expected;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return -1;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    int ended = 0;
    BOOL present = Process32FirstW(snapshot, &entry);
    while (present) {
        if (_wcsicmp(entry.szExeFile, filename) == 0) {
            HANDLE process = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                                         FALSE, entry.th32ProcessID);
            if (process) {
                WCHAR path[32768];
                DWORD count = ARRAYSIZE(path);
                if (QueryFullProcessImageNameW(process, 0, path, &count) && _wcsicmp(path, expected) == 0) {
                    if (TerminateProcess(process, 1)) {
                        ++ended;
                        WaitForSingleObject(process, 5000);
                    }
                }
                CloseHandle(process);
            }
        }
        present = Process32NextW(snapshot, &entry);
    }
    CloseHandle(snapshot);
    return ended;
}

// T-377: ending two hard-coded executables left the sidecar's node.exe running, and that one keeps
// files under $INSTDIR open. The two helpers below take the directory instead: anything whose image
// path sits under it counts, whatever it happens to be called -- adding another helper later needs
// no change here.

// The normalized long path of the candidate, or the input when it cannot be resolved.
static LPCWSTR NormalizeLongPath(LPCWSTR path, LPWSTR buffer, DWORD size) {
    const DWORD length = GetLongPathNameW(path, buffer, size);
    return length > 0 && length < size ? buffer : path;
}

// True when `path` is `directory` or sits below it: case-insensitive, separator-boundary aware, and
// tolerant of a trailing separator on the directory.
static bool PathIsUnder(LPCWSTR path, LPCWSTR directory) {
    size_t length = wcslen(directory);
    while (length > 0 && (directory[length - 1] == L'\\' || directory[length - 1] == L'/')) --length;
    if (length == 0) return false;
    if (_wcsnicmp(path, directory, length) != 0) return false;
    const WCHAR next = path[length];
    return next == L'\0' || next == L'\\' || next == L'/';
}

// Parent PID taken from a fresh snapshot; 0 when unknown. Used to spare the process that launched
// the installer, which would otherwise be killed when a setup copy sits inside the install directory.
static DWORD ParentProcessIdOf(DWORD child) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    DWORD parent = 0;
    BOOL present = Process32FirstW(snapshot, &entry);
    while (present) {
        if (entry.th32ProcessID == child) {
            parent = entry.th32ParentProcessID;
            break;
        }
        present = Process32NextW(snapshot, &entry);
    }
    CloseHandle(snapshot);
    return parent;
}

// Returns 0 while any process runs from inside the directory, 1 when none does, -1 when the process
// list cannot be read -- same convention as InstallerFindProcess.
extern "C" __declspec(dllexport) int __cdecl InstallerFindProcessUnder(LPCWSTR directory) {
    WCHAR rootBuffer[32768];
    LPCWSTR root = NormalizeLongPath(directory, rootBuffer, ARRAYSIZE(rootBuffer));
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return -1;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    int result = 1;
    BOOL present = Process32FirstW(snapshot, &entry);
    while (present) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
        if (process) {
            WCHAR pathBuffer[32768];
            DWORD count = ARRAYSIZE(pathBuffer);
            if (QueryFullProcessImageNameW(process, 0, pathBuffer, &count)) {
                WCHAR longBuffer[32768];
                LPCWSTR path = NormalizeLongPath(pathBuffer, longBuffer, ARRAYSIZE(longBuffer));
                if (PathIsUnder(path, root)) result = 0;
            }
            CloseHandle(process);
        }
        if (result == 0) break;
        present = Process32NextW(snapshot, &entry);
    }
    CloseHandle(snapshot);
    return result;
}

// Ends every process running from inside the directory, skipping the installer itself and the
// process that launched it. Returns how many were ended, or -1 when the process list cannot be read.
extern "C" __declspec(dllexport) int __cdecl InstallerStopProcessesUnder(LPCWSTR directory) {
    WCHAR rootBuffer[32768];
    LPCWSTR root = NormalizeLongPath(directory, rootBuffer, ARRAYSIZE(rootBuffer));
    const DWORD self = GetCurrentProcessId();
    const DWORD parent = ParentProcessIdOf(self);
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return -1;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    int ended = 0;
    BOOL present = Process32FirstW(snapshot, &entry);
    while (present) {
        if (entry.th32ProcessID != self && entry.th32ProcessID != parent) {
            HANDLE process = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                                         FALSE, entry.th32ProcessID);
            if (process) {
                WCHAR pathBuffer[32768];
                DWORD count = ARRAYSIZE(pathBuffer);
                if (QueryFullProcessImageNameW(process, 0, pathBuffer, &count)) {
                    WCHAR longBuffer[32768];
                    LPCWSTR path = NormalizeLongPath(pathBuffer, longBuffer, ARRAYSIZE(longBuffer));
                    if (PathIsUnder(path, root) && TerminateProcess(process, 1)) {
                        ++ended;
                        WaitForSingleObject(process, 5000);
                    }
                }
                CloseHandle(process);
            }
        }
        present = Process32NextW(snapshot, &entry);
    }
    CloseHandle(snapshot);
    return ended;
}

struct ProgressPage {
    InstallProgress progress{GetTickCount64()};
    bool dark;
    UINT dpi;
    ULONG_PTR gdiplus;
    Image* brand;
    HWND bar;
    WCHAR captions[5][128];
    // T-325: the brand bitmap no longer carries the tagline, so the progress page draws its own
    // line in the empty strip at the bottom of the lockup.
    WCHAR tagline[128];
    // T-328: closing mid-install has to ask first -- the files already unpacked stay behind.
    WCHAR abortConfirm[256];
    // The message box runs its own modal loop, so a second click could stack a second prompt.
    bool aborting = false;
    // Repaint only when the painted state actually moves: the GDI+ buffer is 600x500 at 96 DPI
    // and redrawing it 60 times a second bought nothing while the percent was pinned anyway.
    int paintedPercent = -1;
    int paintedStage = -1;
};

// Samples the stock progress bar, which NSIS already drives from the archive it extracts.
// Nothing ever writes a stage/extract property, so reading only those left the overlay frozen
// on "preparing 1%" for the whole install while the files were landing on disk.
static int SampleProgress(ProgressPage* page, HWND window) {
    HWND parent = GetParent(window);
    int stage = static_cast<int>(reinterpret_cast<INT_PTR>(GetPropW(parent, L"HarnessInstaller.Stage")));
    int raw = static_cast<int>(reinterpret_cast<UINT_PTR>(GetPropW(parent, L"HarnessInstaller.ExtractProgress")));
    if (raw <= 0 && page->bar && IsWindow(page->bar)) {
        // PBM_GETPOS; the stock bar is hidden with its page but still tracks extraction.
        raw = static_cast<int>(SendMessageW(page->bar, 0x0408, 0, 0));
        if (raw > 0 && stage == 0) stage = 1;
    }
    page->progress.Advance(stage, raw / 100.0, GetTickCount64());
    return static_cast<int>(page->progress.value);
}

// NSIS shows its page after MUI's SHOW callback; keep its controls off screen.
static LRESULT CALLBACK HiddenPageProc(HWND window, UINT message, WPARAM wparam,
                                      LPARAM lparam, UINT_PTR id, DWORD_PTR) {
    if (message == WM_WINDOWPOSCHANGING) {
        auto* position = reinterpret_cast<WINDOWPOS*>(lparam);
        position->flags = (position->flags & ~SWP_SHOWWINDOW) | SWP_HIDEWINDOW;
    }
    if (message == WM_NCDESTROY) RemoveWindowSubclass(window, HiddenPageProc, id);
    return DefSubclassProc(window, message, wparam, lparam);
}

// The progress page is its own overlay window, so its layout lives here rather than in
// ui-theme.nsh. The brand image is the 600x158 lockup (mark + wordmark, see make-ui-assets.ps1)
// and this page draws its own tagline underneath it -- the wizard pages do the same with a
// label, because a label placed inside the bitmap rect gets covered by the bitmap's static.
// Track and caption sit under the lockup at the same offsets as the wizard pages.
static constexpr INT kBrandTop = 110;
static constexpr INT kBrandWidth = 600;
static constexpr INT kBrandHeight = 158;
// Matches INSTALLER_TAGLINE_Y in ui-theme.nsh.
static constexpr REAL kTaglineY = 276.0f;
static constexpr REAL kTrackX = 64.0f;
static constexpr REAL kTrackY = 396.0f;
static constexpr REAL kTrackWidth = 472.0f;
static constexpr REAL kTrackHeight = 6.0f;
static constexpr REAL kCaptionY = 420.0f;

static void FillProgress(Graphics& graphics, Brush& brush, REAL width) {
    if (width <= 0) return;
    // Anything under the corner diameter renders as a rectangular stub, which reads as a
    // glitch next to the rounded track. Keep a minimum pill instead.
    if (width < kTrackHeight) width = kTrackHeight;
    GraphicsPath path;
    path.AddArc(kTrackX, kTrackY, kTrackHeight, kTrackHeight, 180.0f, 90.0f);
    path.AddArc(kTrackX + width - kTrackHeight, kTrackY, kTrackHeight, kTrackHeight, 270.0f, 90.0f);
    path.AddArc(kTrackX + width - kTrackHeight, kTrackY + kTrackHeight / 2, kTrackHeight, kTrackHeight, 0.0f, 90.0f);
    path.AddArc(kTrackX, kTrackY + kTrackHeight / 2, kTrackHeight, kTrackHeight, 90.0f, 90.0f);
    path.CloseFigure();
    graphics.FillPath(&brush, &path);
}

// T-328: the only abort path NSIS honours while the section runs. WM_CLOSE and
// WM_COMMAND/IDCANCEL are both dropped because the wizard window is disabled, but the stock
// Cancel button still aborts once it is re-enabled -- measured both ways before wiring this up.
static void abortViaStockCancel(HWND parent) {
    HWND cancel = GetDlgItem(parent, 2);
    if (!cancel) return;
    EnableWindow(cancel, TRUE);
    SendMessageW(cancel, BM_CLICK, 0, 0);
}

static LRESULT CALLBACK ProgressProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    auto* page = reinterpret_cast<ProgressPage*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (message == WM_CREATE) {
        page = static_cast<ProgressPage*>(reinterpret_cast<CREATESTRUCTW*>(lparam)->lpCreateParams);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(page));
        SetTimer(window, 1, 33, nullptr);
    }
    if (message == WM_ERASEBKGND) return 1;
    if (message == WM_TIMER && page) {
        const int percent = SampleProgress(page, window);
        const int stage = page->progress.CaptionStage();
        if (percent != page->paintedPercent || stage != page->paintedStage) {
            page->paintedPercent = percent;
            page->paintedStage = stage;
            InvalidateRect(window, nullptr, FALSE);
        }
        return 0;
    }
    if (message == WM_LBUTTONDOWN && page) {
        const int x = LOWORD(lparam) * 96 / page->dpi;
        const int y = HIWORD(lparam) * 96 / page->dpi;
        if (y < 48) {
            HWND parent = GetParent(window);
            if (x >= 548) {
                // T-328: WM_CLOSE is silently dropped here -- NSIS disables the wizard window
                // while the section runs, so the close used to do nothing at all. The one path
                // that does abort is the stock Cancel button, which NSIS also disabled; probing
                // showed EnableWindow(TRUE) + BM_CLICK stops the install. Ask first, because the
                // files already unpacked are left on disk.
                if (!page->aborting &&
                    MessageBoxW(parent, page->abortConfirm, L"WishfulWork",
                                MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2) == IDYES) {
                    page->aborting = true;
                    abortViaStockCancel(parent);
                }
            } else {
                ReleaseCapture();
                SendMessageW(parent, WM_NCLBUTTONDOWN, HTCAPTION, 0);
            }
        }
        return 0;
    }
    if (message == WM_PAINT && page) {
        PAINTSTRUCT paint;
        HDC dc = BeginPaint(window, &paint);
        {
            Bitmap buffer(MulDiv(600, page->dpi, 96), MulDiv(540, page->dpi, 96), PixelFormat32bppPARGB);
            Graphics graphics(&buffer);
            graphics.ScaleTransform(page->dpi / 96.0f, page->dpi / 96.0f);
            graphics.Clear(page->dark ? Color(255, 21, 21, 23) : Color(255, 255, 255, 255));
            graphics.SetSmoothingMode(SmoothingModeAntiAlias);
            graphics.SetInterpolationMode(InterpolationModeHighQualityBicubic);
            graphics.SetPixelOffsetMode(PixelOffsetModeHalf);
            // GDI+ defaults to SystemDefault hinting, which renders small CJK glyphs mushy;
            // grid-fit keeps the caption as crisp as the GDI-drawn wizard labels.
            graphics.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
            graphics.DrawImage(page->brand, Rect(0, kBrandTop, kBrandWidth, kBrandHeight));
            const int percent = SampleProgress(page, window);
            SolidBrush track(page->dark ? Color(255, 97, 102, 107) : Color(255, 233, 236, 242));
            SolidBrush ink(page->dark ? Color(255, 255, 255, 255) : Color(255, 15, 17, 21));
            SolidBrush muted(page->dark ? Color(255, 161, 161, 170) : Color(255, 107, 114, 128));
            // The filled part of the track is the brand accent, not ink: a near-black nub at
            // 1% reads as a rendering fault.
            SolidBrush accent(page->dark ? Color(255, 249, 115, 22) : Color(255, 234, 88, 12));
            FillProgress(graphics, track, kTrackWidth);
            FillProgress(graphics, accent, kTrackWidth * static_cast<REAL>(page->progress.value) / 100);
            FontFamily family(L"Microsoft YaHei UI");
            Font font(&family, 14, FontStyleRegular, UnitPixel);
            StringFormat centered;
            centered.SetAlignment(StringAlignmentCenter);
            centered.SetLineAlignment(StringAlignmentCenter);
            Font taglineFont(&family, 13, FontStyleRegular, UnitPixel);
            graphics.DrawString(page->tagline, -1, &taglineFont, RectF(48, kTaglineY, 504, 20),
                                &centered, &muted);
            WCHAR caption[160];
            wsprintfW(caption, page->captions[page->progress.CaptionStage()], percent);
            SetWindowTextW(window, caption);
            graphics.DrawString(caption, -1, &font, RectF(48, kCaptionY, 504, 22), &centered, &ink);
            // T-328: only the close glyph is drawn now. The minimise button is gone, so the
            // strip up to x=548 is drag area and nothing else.
            Font controls(&family, 16, FontStyleRegular, UnitPixel);
            graphics.DrawString(L"\x00d7", -1, &controls, RectF(548, 8, 40, 32), &centered, &ink);
            Graphics screen(dc);
            screen.DrawImage(&buffer, 0, 0);
        }
        EndPaint(window, &paint);
        if (page->progress.value == 100) SetPropW(GetParent(window), L"HarnessInstaller.CompletedPercent", reinterpret_cast<HANDLE>(100));
        return 0;
    }
    if (message == WM_NCDESTROY && page) {
        KillTimer(window, 1);
        delete page->brand;
        GdiplusShutdown(page->gdiplus);
        delete page;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

// Runs on the NSIS UI thread; the stock installation section runs on its worker.
extern "C" __declspec(dllexport) HWND __cdecl InstallerShowProgress(HWND parent, HWND source,
        BOOL dark, UINT dpi, const WCHAR* brand, const WCHAR* tagline, const WCHAR* preparing,
        const WCHAR* extracting, const WCHAR* copying, const WCHAR* registering,
        const WCHAR* cleaning, const WCHAR* abortConfirm) {
    // NSIS frees every plugin it loads as soon as the call returns, but this call leaves a live
    // window whose WndProc lives in this module, so the class would outlive its own code and the
    // first message to that window would fault. Pin the module for the installer's lifetime.
    // (Not the cause of the frozen 1% - that was SampleProgress reading properties nobody writes.)
    HMODULE module = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                           reinterpret_cast<LPCWSTR>(&ProgressProc), &module)) return nullptr;
    WNDCLASSW type = {};
    type.lpfnWndProc = ProgressProc;
    type.hInstance = module;
    type.lpszClassName = L"HarnessInstallerProgress";
    type.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&type);
    auto* page = new (std::nothrow) ProgressPage{};
    if (!page) return nullptr;
    GdiplusStartupInput startup;
    if (GdiplusStartup(&page->gdiplus, &startup, nullptr) != Ok) { delete page; return nullptr; }
    HWND stockPage = GetParent(source);
    if (!SetWindowSubclass(stockPage, HiddenPageProc, 1, 0)) {
        GdiplusShutdown(page->gdiplus); delete page; return nullptr;
    }
    ShowWindow(stockPage, SW_HIDE);
    page->dark = dark != FALSE;
    page->dpi = dpi;
    page->bar = source;
    const WCHAR* captions[] = {preparing, extracting, copying, registering, cleaning};
    for (int i = 0; i < 5; ++i) lstrcpynW(page->captions[i], captions[i], 128);
    lstrcpynW(page->tagline, tagline ? tagline : L"", 128);
    lstrcpynW(page->abortConfirm, abortConfirm ? abortConfirm : L"", 256);
    page->brand = new Image(brand);
    if (page->brand->GetLastStatus() != Ok) {
        delete page->brand; GdiplusShutdown(page->gdiplus); delete page; return nullptr;
    }
    HWND window = CreateWindowExW(0, type.lpszClassName, L"", WS_CHILD | WS_VISIBLE,
        0, 0, MulDiv(600, dpi, 96), MulDiv(540, dpi, 96), parent, nullptr, module, page);
    if (!window) { delete page->brand; GdiplusShutdown(page->gdiplus); delete page; }
    return window;
}

// NSIS has already reported success. Pump the UI for the bounded final animation,
// including a painted 100% frame, before constructing the interactive finish page.
extern "C" __declspec(dllexport) BOOL __cdecl InstallerFinishProgress(HWND window) {
    auto* page = reinterpret_cast<ProgressPage*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (!page) return FALSE;
    const ULONGLONG started = GetTickCount64();
    SetPropW(GetParent(window), L"HarnessInstaller.Succeeded", reinterpret_cast<HANDLE>(1));
    page->progress.Complete(started);
    while (IsWindow(window) && GetTickCount64() - started < 750) {
        MSG message;
        if (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            if (message.message == WM_QUIT) { PostQuitMessage(static_cast<int>(message.wParam)); return FALSE; }
            TranslateMessage(&message);
            DispatchMessageW(&message);
        } else {
            MsgWaitForMultipleObjectsEx(0, nullptr, 16, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        }
    }
    if (!IsWindow(window)) return FALSE;
    InvalidateRect(window, nullptr, FALSE);
    UpdateWindow(window);
    return TRUE;
}

// T-560: the grey ring is DWM's own 1px window border. Measured 2026-12-04 on Win11 26H2 (26300,
// 150% dpi, this repo's own setup.exe): setting attribute 34 to DWMWA_COLOR_NONE makes the ring
// vanish (#FFFFFF on all four edges) and setting it back to the default brings it straight back
// (#8B8687, two device px = one logical px). So the attribute does work here -- the earlier note
// that "Windows 10 rejects 34" was read off DwmGetWindowAttribute(34), which fails for *every*
// window because the attribute is write-only; the set path returns S_OK.
// That leaves exactly one way to see the ring: DWM painting the frame while 34 is not on the
// window yet. The installer sets it while still HideWindow'd, where DWM drops it, so a window that
// never got the set shows the system border colour as soon as DWM repaints -- and DWM repaints on
// activation changes, which is why it only appeared "after losing focus once".
static HRESULT ApplyBorderNone(HWND window) {
    const DWORD borderNone = 0xFFFFFFFE; // DWMWA_COLOR_NONE
    return DwmSetWindowAttribute(window, 34, &borderNone, sizeof(borderNone));
}

// Applies everything that has to reach the DWM. Split out of InstallerApplyFrame (T-372) because
// it has to run again once the window is actually visible: called while the installer is still
// HideWindow'd, DWM quietly drops part of it, the window comes up square with the system border
// colour -- that is the grey band, and it is why it only happened "sometimes".
static HRESULT ApplyDwmFrame(HWND window) {
    const DWMNCRENDERINGPOLICY policy = DWMNCRP_ENABLED;
    HRESULT result = DwmSetWindowAttribute(window, DWMWA_NCRENDERING_POLICY, &policy, sizeof(policy));
    if (FAILED(result)) return result;
    const DWORD rounded = 2;
    // Windows 10 does not support the Windows 11 corner preference.
    DwmSetWindowAttribute(window, 33, &rounded, sizeof(rounded));
    // T-326: Windows 11 paints a hairline in the system border colour around every
    // frameless window, and the extended {1,1,1,1} frame below keeps that line INSIDE
    // the client area -- on top of the page fill, so it reads as a border whose colour
    // does not match the page. The finish page is the emptiest, which is why it showed
    // worst. DWMWA_COLOR_NONE removes the line and leaves the shadow and the rounded
    // corners alone. Windows 10 rejects attribute 34, and that failure is expected, so
    // it is deliberately not propagated to the caller.
    const HRESULT borderHr = ApplyBorderNone(window);
    // T-560: only pull the frame inside the client area when we can also erase the line in it.
    // Where 34 cannot be set (Windows 10) the {1,1,1,1} band would be free for DWM to fill with
    // the inactive border colour. No extension, no band, nothing to paint. Where it works the old
    // behaviour is kept exactly (the hairline still gets pulled in and erased).
    if (SUCCEEDED(borderHr)) {
        const MARGINS margins = {1, 1, 1, 1};
        result = DwmExtendFrameIntoClientArea(window, &margins);
    }
    SetWindowPos(window, nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    return result;
}

static LRESULT CALLBACK FrameProc(HWND window, UINT message, WPARAM wparam,
                                 LPARAM lparam, UINT_PTR id, DWORD_PTR) {
    // The page owns the whole window, so the non-client area is empty in both forms of this
    // message. Handling only wParam == TRUE left the other form to DefWindowProc, which answers
    // with a client rect inset by the system border -- and whatever it carved off stayed visible
    // as the grey band of the dialog class background (T-372).
    if (message == WM_NCCALCSIZE) return 0;
    if (message == WM_NCPAINT) {
        // Nothing to paint out there; letting the dialog class paint it is how the grey band got
        // drawn in the first place.
        return 0;
    }
    if (message == WM_NCACTIVATE) {
        // T-560: this is the moment DWM repaints the frame, and it repaints it with the system
        // border colour unless attribute 34 is on the window *right now*. Re-asserting it here is
        // what keeps the grey ring from coming back after the window loses focus.
        ApplyBorderNone(window);
        // Both sides skip DefDlgProc now. Measured 2026-12-04 on the user's own live window (the
        // 19:09 package, after the real popup dance): the *activate* side of DefDlgProc paints a
        // legacy 8px dialog frame in COLOR_3DFACE (#F0F0F0) that DWM composites over the client
        // edge -- 2px white rim, then the band, all four edges. A full repaint clears it and
        // another WM_NCACTIVATE(TRUE) paints it straight back, so the default handler draws it
        // and nothing in the normal flow ever repaints over it: that is the persistent grey ring
        // (the DWM border colour ring is a second, thinner artifact on top of it). lParam = -1,
        // which the docs say makes DefWindowProc skip the repaint, does NOT suppress it here
        // (measured: identical band). Nothing out there is supposed to exist anyway (WM_NCCALCSIZE
        // returns 0, WM_NCPAINT returns 0), and the deactivate side has been skipped since the
        // previous cut with no ill effect, so claim both sides handled.
        return TRUE;
    }
    if (message == WM_ACTIVATEAPP) {
        // Same reason as WM_NCACTIVATE: switching to another application repaints the frame too.
        ApplyBorderNone(window);
    }
    if (message == WM_SHOWWINDOW && wparam) {
        // First real show: re-apply now that there is a DWM association. Idempotent, and cheap
        // next to the frame it repairs.
        ApplyDwmFrame(window);
    }
    if (message == WM_NCHITTEST) {
        const LRESULT hit = DefSubclassProc(window, message, wparam, lparam);
        // The installer has a fixed size; its page provides the drag area.
        return hit >= HTLEFT && hit <= HTBOTTOMRIGHT ? HTCLIENT : hit;
    }
    if (message == WM_NCDESTROY) RemoveWindowSubclass(window, FrameProc, id);
    return DefSubclassProc(window, message, wparam, lparam);
}

extern "C" __declspec(dllexport) HRESULT __cdecl InstallerApplyFrame(HWND window) {
    // NSIS may release its DLL reference before the window receives WM_NCDESTROY.
    HMODULE module = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                           reinterpret_cast<LPCWSTR>(&FrameProc), &module)) return E_FAIL;
    if (!SetWindowSubclass(window, FrameProc, 1, 0)) return E_FAIL;
    // 1046 is MUI's header bitmap (a 150x57 Static pinned at 0,0). Every page we show is
    // self-painted, so all it did was paste a white rectangle over the rounded top-left corner.
    const int stockControls[] = {1, 2, 3, 1028, 1046, 1256, 1034, 1035, 1036, 1037, 1038, 1039};
    for (int id : stockControls) {
        HWND child = GetDlgItem(window, id);
        if (child) {
            if (!SetWindowSubclass(child, HiddenPageProc, 1, 0)) return E_FAIL;
            ShowWindow(child, SW_HIDE);
        }
    }
    SetWindowLongW(window, GWL_STYLE, GetWindowLongW(window, GWL_STYLE) | WS_THICKFRAME);
    // Applied here as before, and again by FrameProc on the first WM_SHOWWINDOW: the window is
    // still hidden at this point (ui-lifecycle.nsh calls HideWindow first), and DWM drops part of
    // these attributes on a window it has never seen.
    HRESULT result = ApplyDwmFrame(window);
    if (FAILED(result)) return result;
    // T-327: the NSIS side used to centre with GetSystemMetrics, which on a 150% desktop reports
    // 2520x1680 while SetWindowPos takes 1680x1120 -- two different unit systems, so the window
    // landed at 810,435 with a 900x810 size, i.e. 30px past the right edge and 125px past the
    // bottom. Both numbers here come from the same API family and the same monitor, so they
    // cannot disagree; the size is measured from the window rather than assumed from the theme.
    RECT frame = {0};
    if (GetWindowRect(window, &frame)) {
        MONITORINFO monitor = {sizeof(monitor)};
        const HMONITOR nearest = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
        if (GetMonitorInfoW(nearest, &monitor)) {
            const int width = frame.right - frame.left;
            const int height = frame.bottom - frame.top;
            const int work_width = monitor.rcWork.right - monitor.rcWork.left;
            const int work_height = monitor.rcWork.bottom - monitor.rcWork.top;
            const int x = monitor.rcWork.left + (work_width - width) / 2;
            const int y = monitor.rcWork.top + (work_height - height) / 2;
            SetWindowPos(window, nullptr, x, y, width, height,
                         SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }
    return result;
}

// Present the first interactive page after resource preparation without keeping the installer topmost.
extern "C" __declspec(dllexport) BOOL __cdecl InstallerPresentWelcome(HWND window) {    if (!IsWindowVisible(window)) return FALSE;
    if (!SetWindowPos(window, HWND_TOP, 0, 0, 0, 0,
                      SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) return FALSE;
    if (GetForegroundWindow() != window) {
        FLASHWINFO flash = {sizeof(flash), window, FLASHW_TRAY | FLASHW_TIMERNOFG, 0, 0};
        FlashWindowEx(&flash);
    }
    SetPropW(window, L"HarnessInstaller.Presented", reinterpret_cast<HANDLE>(1));
    return TRUE;
}
