#!/bin/sh
# Package the extension for the Firefox and Chrome stores.
#
# There is still no build step for the *code* — everything shipped is the
# vanilla source. The only thing this script does is split the one
# cross-browser manifest into the two the stores actually want, and zip up
# exactly the files that belong in a package (no zips, docs, or .git).
#
# Chrome MV3 only understands `background.service_worker`; Firefox MV3 only
# understands `background.scripts` and warns about the key it ignores. Keeping
# both in the committed manifest is what makes `about:debugging` and
# `chrome://extensions` work straight from a checkout, so the split happens
# here at package time instead.
#
# Usage: ./build.sh   ->  dist/firefox-<name>-<version>.zip, dist/chrome-...zip
set -eu

cd "$(dirname "$0")"
OUT=dist
rm -rf "$OUT"
mkdir -p "$OUT/firefox" "$OUT/chrome"

# Everything that ships. Anything not listed here stays out of the package.
FILES="background.js cache.js content.js languages.js picker.js picker.css icons options popup translator"

for target in firefox chrome; do
    for f in $FILES; do
        cp -r "$f" "$OUT/$target/"
    done
done

python3 - "$OUT" <<'PY'
import json, sys, copy

out = sys.argv[1]
manifest = json.load(open('manifest.json'))

firefox = copy.deepcopy(manifest)
firefox['background'].pop('service_worker', None)

chrome = copy.deepcopy(manifest)
chrome['background'].pop('scripts', None)
chrome.pop('browser_specific_settings', None)

for name, data in (('firefox', firefox), ('chrome', chrome)):
    with open(f'{out}/{name}/manifest.json', 'w') as fh:
        json.dump(data, fh, indent=2)
        fh.write('\n')

print(manifest['version'])
PY

VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
NAME=local-llm-translator

for target in firefox chrome; do
    (cd "$OUT/$target" && zip -qr "../$target-$NAME-$VERSION.zip" .)
    echo "$OUT/$target-$NAME-$VERSION.zip"
done
