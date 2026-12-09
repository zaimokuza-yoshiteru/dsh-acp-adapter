// A native executable exercises Windows argv, paths, CRLF and pipes without a Google account.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <wchar.h>
#include <windows.h>
#else
#include <unistd.h>
#endif

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--version")) {
        puts(getenv("DSH_TEST_AGY_VERSION"));
        return 0;
    }
    if (argc != 3 || strcmp(argv[1], "usage") || strcmp(argv[2], "--json")) return 2;
#ifdef _WIN32
    FILE *marker = _wfopen(_wgetenv(L"DSH_TEST_AGY_MARKER"), L"a");
#else
    FILE *marker = fopen(getenv("DSH_TEST_AGY_MARKER"), "a");
#endif
    if (!marker) return 3;
    fputs("usage\n", marker);
    fclose(marker);
    if (getenv("DSH_TEST_AGY_HANG")) {
#ifdef _WIN32
        Sleep(60000);
#else
        sleep(60);
#endif
        return 4;
    }
    const char *error = getenv("DSH_TEST_AGY_ERROR");
    if (error) {
        fprintf(stderr, "%s\n", error);
        return 1;
    }
    puts(getenv("DSH_TEST_AGY_OUTPUT"));
    return 0;
}
