/**
 * native/burnoff-shim.c
 * Minimal zero-dependency native IPC micro-client for Burnoff warm daemon hooks.
 * Connects directly to the workspace named pipe (Windows) or Unix domain socket (POSIX),
 * forwards stdin JSON-RPC, and falls back to `node hooks/<event>.mjs` if the daemon is cold.
 *
 * Build (Windows MSVC / MinGW):  gcc -O2 -s native/burnoff-shim.c -o burnoff-shim.exe
 * Build (POSIX):                  cc -O2 -s native/burnoff-shim.c -o burnoff-shim
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#endif

static int read_all_stdin(char **out_buf, size_t *out_len) {
  size_t cap = 65536;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) return 0;
  for (;;) {
    size_t n = fread(buf + len, 1, cap - len - 1, stdin);
    len += n;
    if (n == 0) break;
    if (cap - len - 1 == 0) {
      if (cap >= 4 * 1024 * 1024) break;
      cap *= 2;
      char *grown = (char *)realloc(buf, cap);
      if (!grown) { free(buf); return 0; }
      buf = grown;
    }
  }
  buf[len] = '\0';
  *out_buf = buf;
  *out_len = len;
  return 1;
}

int main(int argc, char **argv) {
  const char *ipc_path = getenv("BURNOFF_IPC_PATH");
  const char *fallback_cmd = argc > 1 ? argv[1] : NULL;
  char *stdin_buf = NULL;
  size_t stdin_len = 0;
  if (!read_all_stdin(&stdin_buf, &stdin_len)) return 1;

  if (ipc_path && ipc_path[0]) {
    const char *prefix = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hook.claude.preToolUse\",\"params\":{\"event\":";
    const char *suffix = "}}\n";
    size_t frame_len = strlen(prefix) + stdin_len + strlen(suffix);
    char *frame = (char *)malloc(frame_len + 1);
    if (frame) {
      memcpy(frame, prefix, strlen(prefix));
      memcpy(frame + strlen(prefix), stdin_buf, stdin_len);
      memcpy(frame + strlen(prefix) + stdin_len, suffix, strlen(suffix) + 1);

#ifdef _WIN32
      HANDLE hPipe = CreateFileA(ipc_path, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
      if (hPipe != INVALID_HANDLE_VALUE) {
        DWORD written = 0, read_bytes = 0;
        WriteFile(hPipe, frame, (DWORD)frame_len, &written, NULL);
        char resp[65536];
        if (ReadFile(hPipe, resp, sizeof(resp) - 1, &read_bytes, NULL) && read_bytes > 0) {
          resp[read_bytes] = '\0';
          fputs(resp, stdout);
          CloseHandle(hPipe);
          free(frame);
          free(stdin_buf);
          return 0;
        }
        CloseHandle(hPipe);
      }
#else
      int fd = socket(AF_UNIX, SOCK_STREAM, 0);
      if (fd >= 0) {
        struct sockaddr_un addr;
        memset(&addr, 0, sizeof(addr));
        addr.sun_family = AF_UNIX;
        strncpy(addr.sun_path, ipc_path, sizeof(addr.sun_path) - 1);
        if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
          write(fd, frame, frame_len);
          char resp[65536];
          ssize_t n = read(fd, resp, sizeof(resp) - 1);
          if (n > 0) {
            resp[n] = '\0';
            fputs(resp, stdout);
            close(fd);
            free(frame);
            free(stdin_buf);
            return 0;
          }
        }
        close(fd);
      }
#endif
      free(frame);
    }
  }

  /* Fallback: invoke Node entrypoint if daemon pipe was not yet warm. */
  if (fallback_cmd && fallback_cmd[0]) {
    FILE *pipe =
#ifdef _WIN32
      _popen(fallback_cmd, "wb");
#else
      popen(fallback_cmd, "w");
#endif
    if (pipe) {
      fwrite(stdin_buf, 1, stdin_len, pipe);
      int rc =
#ifdef _WIN32
        _pclose(pipe);
#else
        pclose(pipe);
#endif
      free(stdin_buf);
      return rc;
    }
  }
  free(stdin_buf);
  return 0;
}
