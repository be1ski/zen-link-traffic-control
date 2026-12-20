#!/bin/sh
# Packs src/ and LICENSE into an add-on archive: build.sh [output.xpi], default dist/zen-link-traffic-control.xpi.
set -eu
root=$(cd "$(dirname "$0")" && pwd)
out=${1:-$root/dist/zen-link-traffic-control.xpi}
case $out in
  *.xpi) ;;
  *) echo "build.sh: the output path must end in .xpi: $out" >&2; exit 2 ;;
esac
case $out in /*) ;; *) out=$PWD/$out ;; esac
mkdir -p "$(dirname "$out")"
rm -f "$out"
zip -q -X -j -MM "$out" "$root/src/manifest.json" "$root/src/schema.json" "$root/src/parent.js" \
  "$root/src/options.html" "$root/src/options.js" "$root/src/options.css" "$root/src/icon.svg" "$root/LICENSE"
