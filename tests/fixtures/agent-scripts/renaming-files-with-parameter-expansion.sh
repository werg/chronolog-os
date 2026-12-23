#!/usr/bin/env bash
# Renaming files with parameter expansion
mkdir -p photos && cd photos
touch IMG_001.JPG IMG_002.JPG "holiday pic.jpeg" notes.txt
for f in *.JPG *.jpeg; do
  [ -e "$f" ] || continue
  stem=${f%.*}
  ext=${f##*.}
  new="$(echo "$stem" | tr 'A-Z ' 'a-z_').jpg"
  mv -- "$f" "$new"
  echo "$f ($ext) -> $new"
done
ls
path=/usr/local/lib/libfoo.so.1.2
echo "${path##*/} ${path%/*} ${path%%.*} ${#path} ${path:5:5} ${path/lib/LIB} ${path//lib/LIB}"
echo "${missing:-default} ${missing:+set}${path:+set}"
