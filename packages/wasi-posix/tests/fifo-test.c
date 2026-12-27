/* SPDX-License-Identifier: MIT */
/* FIFOs, as Linux has them: what this prints is the same there. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static const char *said(int rc) { return rc < 0 ? strerror(errno) : "ok"; }
static const char *events(int e) { return e & POLLIN ? "data" : e & POLLHUP ? "end" : e ? "other" : "none"; }
static void none(int signal) { (void)signal; }
static void look(const char *path) {
  struct stat st;
  if (stat(path, &st)) printf("%s: %s\n", path, said(-1));
  else printf("%s: %s %03o %ld\n", path, S_ISFIFO(st.st_mode) ? "fifo" : S_ISREG(st.st_mode) ? "file" : "other", (unsigned)st.st_mode & 0777, (long)st.st_size);
}
static int ends(pid_t pid) { int status = -1; while (waitpid(pid, &status, 0) < 0 && errno == EINTR); return WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status); }

int main(void) {
  char dir[] = "/tmp/fifo-XXXXXX", text[64];
  setvbuf(stdout, NULL, _IONBF, 0);
  signal(SIGPIPE, SIG_IGN);
  if (!mkdtemp(dir) || chdir(dir)) return 1;
  umask(027);
  int rc;
  rc = mkfifo("a", 0666); printf("mkfifo %s\n", said(rc)); look("a");
  rc = mkfifo("a", 0666); printf("again %s\n", said(rc));
  rc = mkfifo("no/a", 0666); printf("nowhere %s\n", said(rc));
  rc = mknod("b", S_IFIFO | 0600, 0); printf("mknod %s\n", said(rc)); look("b");
  rc = chmod("b", 0640); printf("chmod %s\n", said(rc)); look("b");
  rc = symlink("a", "l"); look("l");

  /* Two programs that exchange lines: each open waits for the other side, however it is made */
  pid_t pid = fork();
  if (!pid) {
    FILE *in = fopen("a", "r"), *out = fopen("b", "w");
    while (fgets(text, sizeof text, in)) fprintf(out, "<%.*s>", (int)strcspn(text, "\n"), text);
    fclose(out);
    _exit(3);
  }
  FILE *out = fopen("l", "w"), *in = fopen("b", "r");
  fputs("one\ntwo\n", out);
  fclose(out);
  printf("came %s", fgets(text, sizeof text, in) ? text : "nothing"); printf(", end %d", fgetc(in)); fclose(in);
  printf(", %d\n", ends(pid)); 

  /* A program that only opens it meets one that does too, and nothing is left behind */
  pid = fork();
  if (!pid) _exit(close(open("a", O_WRONLY | O_CREAT | O_TRUNC, 0666)) ? 1 : 0);
  int r = open("a", O_RDONLY);
  printf("read %zd", read(r, text, sizeof text)); printf(", %d\n", ends(pid)); close(r);

  /* Without waiting */
  int w = open("a", O_WRONLY | O_NONBLOCK);
  printf("write end %s\n", said(w));
  r = open("a", O_RDONLY | O_NONBLOCK);
  printf("read end %s, %zd\n", said(r), read(r, text, sizeof text));
  struct pollfd p = {r, POLLIN, 0};
  rc = poll(&p, 1, 0); printf("poll %d %s\n", rc, events(p.revents));
  w = open("a", O_WRONLY | O_NONBLOCK);
  rc = (int)read(r, text, sizeof text); printf("empty %s\n", said(rc));
  printf("write %zd", write(w, "hello", 5)); rc = poll(&p, 1, 0); printf(", poll %d %s", rc, events(p.revents)); printf(", read %zd\n", read(r, text, sizeof text));
  close(w); rc = poll(&p, 1, 0); printf("left: poll %d %s, read %zd\n", rc, events(p.revents), read(r, text, sizeof text));
  w = open("a", O_WRONLY); close(r); rc = (int)write(w, "x", 1); printf("nobody reads: %s\n", said(rc)); close(w);

  /* To read and write it waits for nobody */
  int both = open("a", O_RDWR);
  printf("both %zd", write(both, "abc", 3)); printf(" %zd %d\n", read(both, text, 2), (fcntl(both, F_GETFL) & O_ACCMODE) == O_RDWR);
  struct stat st, at;
  fstat(both, &st); stat("a", &at); printf("the same file %d, fifo %d, size %ld\n", st.st_ino == at.st_ino, S_ISFIFO(st.st_mode), (long)st.st_size);

  /* It keeps its pipe under another name, and one that is made in its place has another */
  rc = rename("a", "c"); w = open("c", O_WRONLY | O_NONBLOCK); printf("renamed %s\n", said(w)); close(w);
  rc = mkfifo("a", 0600); w = open("a", O_WRONLY | O_NONBLOCK); printf("another %s\n", said(w));
  rc = unlink("c"); printf("unlinked %s, still %zd\n", said(rc), read(both, text, sizeof text)); close(both);

  /* A signal ends the wait where the handler does not have calls go on, and nothing stays open */
  struct sigaction act = {.sa_handler = none};
  sigaction(SIGALRM, &act, NULL);
  alarm(1); rc = open("a", O_RDONLY); printf("signal: %s\n", said(rc));
  w = open("a", O_WRONLY | O_NONBLOCK); printf("gone %s\n", said(w));

  rc = open("a", O_RDONLY | O_DIRECTORY); printf("directory %s\n", said(rc));
  rc = open("a", O_WRONLY | O_CREAT | O_EXCL, 0600); printf("exclusive %s\n", said(rc));
  int files = 0;
  DIR *d = opendir(".");
  for (struct dirent *e; (e = readdir(d));) files += e->d_name[0] != '.';
  closedir(d);
  rc = unlink("a") | unlink("b") | unlink("l"); printf("%d names, %s\n", files, said(rc));
  return chdir("/") || rmdir(dir);
}
