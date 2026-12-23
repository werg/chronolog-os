#!/usr/bin/env bash
# Making, copying, moving and removing
mkdir -pv a/b/c; mkdir d; mkdir d 2>/dev/null; echo $?
mkdir -m 700 e; stat -c '%a %F' e; rmdir -p a/b/c; ls
echo 1 > a; echo 2 > b; cp -n a b; mv -n a b; cat a b
cp -v a c; mv -v c k; cp -vt d a b; ls d
mkdir -p s/t; echo x > s/f; echo y > s/t/g; echo z > s/.h
cp -r s/. new; ls -A new; cp -r s dst; cp -r s dst; ls -A dst
cp s other 2>/dev/null; echo $?; cp a b c 2>/dev/null; echo $?
rm s 2>/dev/null; echo $?; rm -f s 2>/dev/null; echo $?; rm -f none; echo $?
rm -rv s | sort; rm -v a; mkdir em; rm -dv em; rm 2>/dev/null; echo $?
ln b d/new; cat d/new; ln b d/new 2>/dev/null; echo $?; ln -f b d/new; ls d
