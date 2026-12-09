/* A standalone window with a known title and two solid colors for DSH Windows capture. */
#define UNICODE
#include <windows.h>
#include <stdio.h>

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

int main(void) {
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
