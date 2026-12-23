#!/usr/bin/env bash
# Archives, checksums and encodings
echo hello > f; cp f g; gzip f; ls; gzip -dc f.gz; gunzip f.gz; ls; gzip -k f; ls
gzip f 2>/dev/null </dev/null; echo $?; zcat f.gz; gzip -9f f; ls; gunzip g 2>/dev/null; echo $?
mkdir t o; printf '#!/bin/sh\n' > t/r; echo y > t/p; chmod 755 t/r; chmod 644 t/p
tar -czf a.tgz t; rm -r t; tar -xvf a.tgz | sort; stat -c '%a %n' t/r t/p; tar -tf a.tgz | sort; tar -xf a.tgz -C o --strip-components=1; ls o
sha256sum g t/p > sums; cat sums; sha256sum -c sums; echo changed > g; sha256sum -c sums 2>/dev/null; echo $?
sha256sum --quiet -c sums 2>/dev/null; sha256sum --status -c sums; echo $?; sha1sum < t/p
printf '%0100d' 7 | base64; printf abc | base64 -w0; echo; printf 'YWJj' | base64 -d; echo; echo '!!' | base64 -d 2>/dev/null; echo $?
