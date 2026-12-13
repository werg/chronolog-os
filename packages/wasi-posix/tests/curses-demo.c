/* SPDX-License-Identifier: MIT */
/* A curses program for the proc-tree terminal: a framed window showing the terminal size, the
 * last key and a counter; it redraws on resize (KEY_RESIZE from SIGWINCH) and quits on 'q'. */
#include <curses.h>
#include <string.h>

static void draw(int key, int count) {
  erase();
  box(stdscr, 0, 0);
  attron(A_BOLD);
  mvprintw(1, 2, "chronolog curses");
  attroff(A_BOLD);
  mvprintw(2, 2, "size %dx%d", COLS, LINES);
  if (key) mvprintw(3, 2, "key %s (%d)", keyname(key), count);
  mvprintw(LINES - 2, 2, "q quits");
  refresh();
}

int main(void) {
  initscr();
  cbreak();
  noecho();
  keypad(stdscr, TRUE);
  curs_set(0);
  int key = 0, count = 0;
  draw(0, 0);
  while ((key = getch()) != 'q') {
    if (key == ERR) continue;
    count++;
    draw(key, count);
  }
  endwin();
  printf("curses done after %d keys\n", count);
  return 0;
}
