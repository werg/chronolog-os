/* SPDX-License-Identifier: MIT */
/* There are no interfaces (network.c). */
#ifndef CHRONOLOG_POSIX_NET_IF_H
#define CHRONOLOG_POSIX_NET_IF_H
#include <sys/socket.h>
#ifdef __cplusplus
extern "C" {
#endif
#define IF_NAMESIZE 16
#define IFNAMSIZ IF_NAMESIZE
#define IFF_UP 0x1
#define IFF_BROADCAST 0x2
#define IFF_LOOPBACK 0x8
struct if_nameindex { unsigned if_index; char *if_name; };
unsigned if_nametoindex(const char *);
char *if_indextoname(unsigned, char *);
#ifdef __cplusplus
}
#endif
#endif
