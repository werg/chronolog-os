# SPDX-License-Identifier: MIT
# Build libchronolog-posix.a for wasm32-wasip1:  make CC=wasm32-unknown-wasip1-cc AR=wasm32-unknown-wasip1-ar
CC ?= cc
AR ?= ar
PREFIX ?= /usr/local
CFLAGS ?= -O2
WARN = -Wall -Wextra -Werror -Wno-unused-parameter
SRCS = $(wildcard src/*.c)
OBJS = $(SRCS:src/%.c=build/%.o)

# The library, and its base: without the files that import what only the newest runtime has (fork.c,
# modes.c), for a program that links an archive whole (Python's interpreter).
LIBS = build/libchronolog-posix.a build/libchronolog-posix-base.a

all: $(LIBS)

build/%.o: src/%.c src/internal.h $(wildcard include/*.h include/*/*.h)
	@mkdir -p build
	$(CC) $(CFLAGS) $(EXTRA) $(WARN) -std=c11 -D_GNU_SOURCE -isystem include -c $< -o $@

# siglongjmp calls longjmp, which wasi-libc provides only with Wasm exception handling.
build/sigjmp.o: EXTRA = -mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false

build/libchronolog-posix.a: $(OBJS)
	rm -f $@
	$(AR) rcs $@ $(OBJS)

build/libchronolog-posix-base.a: $(OBJS)
	rm -f $@
	$(AR) rcs $@ $(filter-out build/fork.o build/modes.o,$(OBJS))

install: $(LIBS)
	mkdir -p $(PREFIX)/lib $(PREFIX)/include
	cp $(LIBS) $(PREFIX)/lib/
	cp -r include/. $(PREFIX)/include/

clean:
	rm -rf build

.PHONY: all install clean
