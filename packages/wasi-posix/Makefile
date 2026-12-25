# SPDX-License-Identifier: MIT
# Build libchronolog-posix.a for wasm32-wasip1:  make CC=wasm32-unknown-wasip1-cc AR=wasm32-unknown-wasip1-ar
CC ?= cc
AR ?= ar
PREFIX ?= /usr/local
CFLAGS ?= -O2
WARN = -Wall -Wextra -Werror -Wno-unused-parameter
SRCS = $(wildcard src/*.c)
OBJS = $(SRCS:src/%.c=build/%.o)

# The library, and its base: without fork.c, which imports what only the newest runtime has, and
# wrap.c, which needs the linker's --wrap, for a program that links an archive whole (Python's interpreter). -basic is the library for
# a runtime before posix-processes-v1: fork says ENOSYS, and so does chmod unless the file has the
# mode already.
LIBS = build/libchronolog-posix.a build/libchronolog-posix-base.a build/libchronolog-posix-basic.a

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
	$(AR) rcs $@ $(filter-out build/fork.o build/wrap.o,$(OBJS))

build/basic/%.o: src/%.c src/internal.h
	@mkdir -p build/basic
	$(CC) $(CFLAGS) $(WARN) -DBASIC -std=c11 -D_GNU_SOURCE -isystem include -c $< -o $@

build/libchronolog-posix-basic.a: $(OBJS) build/basic/fork.o build/basic/modes.o
	rm -f $@
	$(AR) rcs $@ $(filter-out build/fork.o build/modes.o,$(OBJS)) build/basic/fork.o build/basic/modes.o

install: $(LIBS)
	mkdir -p $(PREFIX)/lib $(PREFIX)/include
	cp $(LIBS) $(PREFIX)/lib/
	cp -r include/. $(PREFIX)/include/

clean:
	rm -rf build

.PHONY: all install clean
