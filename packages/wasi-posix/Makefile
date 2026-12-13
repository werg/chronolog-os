# SPDX-License-Identifier: MIT
# Build libchronolog-posix.a for wasm32-wasip1:  make CC=wasm32-unknown-wasip1-cc AR=wasm32-unknown-wasip1-ar
CC ?= cc
AR ?= ar
PREFIX ?= /usr/local
CFLAGS ?= -O2
WARN = -Wall -Wextra -Werror -Wno-unused-parameter
SRCS = $(wildcard src/*.c)
OBJS = $(SRCS:src/%.c=build/%.o)

all: build/libchronolog-posix.a

build/%.o: src/%.c src/internal.h $(wildcard include/*.h include/sys/*.h)
	@mkdir -p build
	$(CC) $(CFLAGS) $(EXTRA) $(WARN) -std=c11 -D_GNU_SOURCE -isystem include -c $< -o $@

# siglongjmp calls longjmp, which wasi-libc provides only with Wasm exception handling.
build/sigjmp.o: EXTRA = -mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false

build/libchronolog-posix.a: $(OBJS)
	rm -f $@
	$(AR) rcs $@ $(OBJS)

install: build/libchronolog-posix.a
	mkdir -p $(PREFIX)/lib $(PREFIX)/include/sys
	cp build/libchronolog-posix.a $(PREFIX)/lib/
	cp include/*.h $(PREFIX)/include/
	cp include/sys/*.h $(PREFIX)/include/sys/

clean:
	rm -rf build

.PHONY: all install clean
