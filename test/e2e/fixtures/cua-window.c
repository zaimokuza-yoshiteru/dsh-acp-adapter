/* A standalone window with a known title and two solid colors for DSH Windows capture. */
#define UNICODE
#define COBJMACROS
#include <windows.h>
#include <exdisp.h>
#include <wtsapi32.h>
#include <stdio.h>
#include <string.h>

/* Repeat DSH's read-only DesktopSession checks and ShellBroker's SWC_DESKTOP lookup.
   This never opens an application through Explorer or asks to unlock the desktop. */
static int desktop_status(void) {
    DWORD session = 0, size = 0;
    int wts_state = -1;
    LPWSTR state = NULL;
    if (ProcessIdToSessionId(GetCurrentProcessId(), &session) &&
        WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSConnectState, &state, &size)) {
        if (size >= sizeof(WTS_CONNECTSTATE_CLASS)) wts_state = *(WTS_CONNECTSTATE_CLASS *)state;
        WTSFreeMemory(state);
    }
    HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    const char *input_desktop = "unknown";
    if (input) {
        WCHAR name[256];
        if (GetUserObjectInformationW(input, UOI_NAME, name, sizeof(name), &size))
            input_desktop = lstrcmpiW(name, L"Default") == 0 ? "default" : "other";
        CloseDesktop(input);
    } else if (GetLastError() == ERROR_ACCESS_DENIED) {
        input_desktop = "access-denied";
    }
    IShellWindows *windows = NULL;
    IDispatch *desktop = NULL;
    int found = 0;
    HRESULT initialized = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    HRESULT opened = initialized;
    HRESULT lookup = E_PENDING;
    if (SUCCEEDED(initialized)) {
        opened = CoCreateInstance(&CLSID_ShellWindows, NULL, CLSCTX_ALL, &IID_IShellWindows, (void **)&windows);
        if (SUCCEEDED(opened) && windows) {
            VARIANT location, root;
            VariantInit(&location);
            VariantInit(&root);
            V_VT(&location) = VT_I4;
            V_I4(&location) = 0;
            long handle = 0;
            lookup = IShellWindows_FindWindowSW(windows, &location, &root, SWC_DESKTOP, &handle, SWFO_NEEDDISPATCH, &desktop);
            found = SUCCEEDED(lookup) && desktop != NULL;
            if (desktop) IDispatch_Release(desktop);
            IShellWindows_Release(windows);
        }
        CoUninitialize();
    }
    printf("{\"session\":%lu,\"wtsState\":%d,\"inputDesktop\":\"%s\",\"shellWindow\":%s,"
           "\"shellCom\":\"%08lx\",\"desktopLookup\":\"%08lx\",\"desktopDispatch\":%s}\n",
           session, wts_state, input_desktop, GetShellWindow() ? "true" : "false",
           (unsigned long)opened, (unsigned long)lookup, found ? "true" : "false");
    return 0;
}

static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM key, LPARAM data) {
    if (message == WM_PAINT) {
        PAINTSTRUCT paint;
        HDC dc = BeginPaint(window, &paint);
        RECT area;
        GetClientRect(window, &area);
        RECT left = area;
        left.right = area.right / 2;
        HBRUSH green = CreateSolidBrush(RGB(25, 190, 70));
        HBRUSH purple = CreateSolidBrush(RGB(210, 35, 190));
        FillRect(dc, &area, green);
        FillRect(dc, &left, purple);
        DeleteObject(green);
        DeleteObject(purple);
        EndPaint(window, &paint);
        return 0;
    }
    if (message == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(window, message, key, data);
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--desktop-status") == 0) return desktop_status();
    WNDCLASSW klass = {0};
    klass.lpfnWndProc = window_proc;
    klass.hInstance = GetModuleHandleW(NULL);
    klass.lpszClassName = L"DshCuaFixture";
    if (!RegisterClassW(&klass)) return 1;
    HWND window = CreateWindowExW(0, klass.lpszClassName, L"DSH ACP fixture colors",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 360, 260, NULL, NULL, klass.hInstance, NULL);
    if (!window) return 2;
    ShowWindow(window, SW_SHOWNORMAL);
    UpdateWindow(window);
    puts("ready");
    fflush(stdout);
    MSG message;
    while (GetMessageW(&message, NULL, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return 0;
}
