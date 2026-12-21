#include <windows.h>
#include <shellapi.h>
#include <stdio.h>

#define IDC_BTN_ALL    101
#define IDC_BTN_TEMP   102
#define IDC_BTN_BIN    103
#define IDC_BTN_UPDATE 104
#define IDC_LOG        105

static HWND hLog;
static HWND hBtnAll, hBtnTemp, hBtnBin, hBtnUpdate;
static volatile LONG g_busy = 0;

static void logmsg(const char *s)
{
    SendMessageA(hLog, LB_ADDSTRING, 0, (LPARAM)s);
    int n = (int)SendMessageA(hLog, LB_GETCOUNT, 0, 0);
    if (n > 0) SendMessageA(hLog, LB_SETTOPINDEX, n - 1, 0);
}

static void run_cmd(const char *cmd)
{
    char buf[1024];
    snprintf(buf, sizeof(buf), "cmd.exe /c %s >nul 2>&1", cmd);
    system(buf);
}

static void clean_temp(void)
{
    char buf[512];
    logmsg("[1/3] 正在清理临时文件...");
    const char *t = getenv("TEMP");
    if (t) { snprintf(buf, sizeof(buf), "del /f /s /q \"%s\\*\"", t); run_cmd(buf); }
    const char *w = getenv("windir");
    if (w) {
        snprintf(buf, sizeof(buf), "del /f /s /q \"%s\\Temp\\*\"", w); run_cmd(buf);
        snprintf(buf, sizeof(buf), "del /f /s /q \"%s\\Prefetch\\*\"", w); run_cmd(buf);
    }
    logmsg("临时文件清理完成。");
}

static void clean_bin(void)
{
    logmsg("[2/3] 正在清理回收站...");
    HRESULT hr = SHEmptyRecycleBinA(NULL, NULL,
        SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND);
    logmsg(SUCCEEDED(hr) ? "回收站清理完成。" : "回收站清理失败。");
}

static void clean_update(void)
{
    char buf[512];
    const char *w = getenv("windir");
    logmsg("[3/3] 正在清理 Windows 更新缓存...");
    run_cmd("net stop wuauserv");
    if (w) {
        snprintf(buf, sizeof(buf),
            "del /f /s /q \"%s\\SoftwareDistribution\\Download\\*\"", w);
        run_cmd(buf);
    }
    run_cmd("net start wuauserv");
    logmsg("更新缓存清理完成。");
}

static DWORD WINAPI worker(LPVOID param)
{
    int mode = (int)(intptr_t)param;
    if (mode == IDC_BTN_ALL || mode == IDC_BTN_TEMP) clean_temp();
    if (mode == IDC_BTN_ALL || mode == IDC_BTN_BIN) clean_bin();
    if (mode == IDC_BTN_ALL || mode == IDC_BTN_UPDATE) clean_update();
    logmsg("全部完成。");
    EnableWindow(hBtnAll, TRUE);
    EnableWindow(hBtnTemp, TRUE);
    EnableWindow(hBtnBin, TRUE);
    EnableWindow(hBtnUpdate, TRUE);
    InterlockedExchange(&g_busy, 0);
    return 0;
}

static void start_clean(int mode)
{
    if (InterlockedCompareExchange(&g_busy, 1, 0)) return;
    EnableWindow(hBtnAll, FALSE);
    EnableWindow(hBtnTemp, FALSE);
    EnableWindow(hBtnBin, FALSE);
    EnableWindow(hBtnUpdate, FALSE);
    logmsg("开始清理...");
    CreateThread(NULL, 0, worker, (LPVOID)(intptr_t)mode, 0, NULL);
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch (msg) {
    case WM_CREATE: {
        HFONT font = CreateFontA(18, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
            DEFAULT_QUALITY, DEFAULT_PITCH, "Microsoft YaHei");
        hBtnAll = CreateWindowA("BUTTON", "一键清理",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
            20, 16, 120, 36, hwnd, (HMENU)IDC_BTN_ALL, NULL, NULL);
        hBtnTemp = CreateWindowA("BUTTON", "清理临时文件",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
            160, 16, 130, 36, hwnd, (HMENU)IDC_BTN_TEMP, NULL, NULL);
        hBtnBin = CreateWindowA("BUTTON", "清理回收站",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
            310, 16, 120, 36, hwnd, (HMENU)IDC_BTN_BIN, NULL, NULL);
        hBtnUpdate = CreateWindowA("BUTTON", "清理更新缓存",
            WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
            20, 64, 130, 36, hwnd, (HMENU)IDC_BTN_UPDATE, NULL, NULL);
        HWND hTip = CreateWindowA("STATIC",
            "只清临时文件、回收站、更新缓存，不动你的文件。",
            WS_CHILD | WS_VISIBLE | SS_LEFT,
            170, 72, 280, 20, hwnd, NULL, NULL, NULL);
        hLog = CreateWindowA("LISTBOX", NULL,
            WS_CHILD | WS_VISIBLE | WS_VSCROLL | LBS_NOINTEGRALHEIGHT,
            20, 116, 430, 210, hwnd, (HMENU)IDC_LOG, NULL, NULL);
        SendMessageA(hLog, WM_SETFONT, (WPARAM)font, TRUE);
        SendMessageA(hBtnAll, WM_SETFONT, (WPARAM)font, TRUE);
        SendMessageA(hBtnTemp, WM_SETFONT, (WPARAM)font, TRUE);
        SendMessageA(hBtnBin, WM_SETFONT, (WPARAM)font, TRUE);
        SendMessageA(hBtnUpdate, WM_SETFONT, (WPARAM)font, TRUE);
        SendMessageA(hTip, WM_SETFONT, (WPARAM)font, TRUE);
        logmsg("就绪。点“一键清理”开始。");
        break;
    }
    case WM_COMMAND:
        if (HIWORD(wp) == BN_CLICKED) {
            switch (LOWORD(wp)) {
            case IDC_BTN_ALL:    start_clean(IDC_BTN_ALL);    break;
            case IDC_BTN_TEMP:   start_clean(IDC_BTN_TEMP);   break;
            case IDC_BTN_BIN:    start_clean(IDC_BTN_BIN);    break;
            case IDC_BTN_UPDATE: start_clean(IDC_BTN_UPDATE); break;
            }
        }
        break;
    case WM_DESTROY:
        PostQuitMessage(0);
        break;
    default:
        return DefWindowProcA(hwnd, msg, wp, lp);
    }
    return 0;
}

int WINAPI WinMain(HINSTANCE hi, HINSTANCE hp, LPSTR cl, int cs)
{
    WNDCLASSA wc = {0};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hi;
    wc.hCursor = LoadCursor(NULL, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)(COLOR_BTNFACE + 1);
    wc.lpszClassName = "CleanDiskGui";
    RegisterClassA(&wc);

    HWND hwnd = CreateWindowA("CleanDiskGui", "清理磁盘",
        WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,
        CW_USEDEFAULT, CW_USEDEFAULT, 490, 380,
        NULL, NULL, hi, NULL);
    ShowWindow(hwnd, cs);
    UpdateWindow(hwnd);

    MSG m;
    while (GetMessageA(&m, NULL, 0, 0)) {
        TranslateMessage(&m);
        DispatchMessageA(&m);
    }
    return (int)m.wParam;
}
