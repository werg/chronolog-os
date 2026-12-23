#!/usr/bin/env bash
# Comparing files
printf 'a\nb\nc\nd\n' > x; printf 'a\nB\nc\nd\ne\n' > y
diff x y; echo "status $?"; diff y x; diff -q x y; diff -s x x
diff -U1 x y | tail -n +3; diff -u x y | sed 's/\t.*//'
printf '1\n2\n3\n4\n5\n6\n7\n8\n9\n' > x; printf '0\n1\n2\n4\n5\nfive\nsix\n6\n7\nNINE\nTEN' > y; : > e
diff x y; diff y x; diff e x; diff x e
printf 'abc\n' > f; printf 'abd\n' > g; cmp f g; cmp -s f g; echo $?
printf 'a\nb\nd\n' > p; printf 'b\nc\nd\n' > q; comm p q; comm -12 p q
