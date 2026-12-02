#!/usr/bin/env bash
# Runs the unit tests in headless Microsoft Edge (or Chrome) - no Node.js needed.
# Usage:  bash scripts/test.sh            # all tests
#         bash scripts/test.sh scoring    # only tests whose "file :: name" contains "scoring"
# Exit code 0 = all passed, 1 = failures (or the runner did not finish).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FILTER="${1:-}"

BROWSER=""
for b in \
  "/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
  "/c/Program Files/Microsoft/Edge/Application/msedge.exe" \
  "/c/Program Files/Google/Chrome/Application/chrome.exe" \
  "/c/Program Files (x86)/Google/Chrome/Application/chrome.exe" \
  "$(command -v msedge 2>/dev/null)" "$(command -v google-chrome 2>/dev/null)" "$(command -v chromium 2>/dev/null)"; do
  if [ -n "$b" ] && [ -x "$b" ]; then BROWSER="$b"; break; fi
done
if [ -z "$BROWSER" ]; then echo "No Edge/Chrome found" >&2; exit 2; fi

# Fresh browser profile per run, kept inside the repo (git-ignored).
PROFILE="$ROOT/.test-profile/run-$$-$RANDOM"
mkdir -p "$PROFILE"
if command -v cygpath >/dev/null 2>&1; then
  PROFILE_ARG="$(cygpath -w "$PROFILE")"
  PAGE="file:///$(cygpath -m "$ROOT")/tests/run.html"
else
  PROFILE_ARG="$PROFILE"
  PAGE="file://$ROOT/tests/run.html"
fi
ENC_FILTER="$(printf '%s' "$FILTER" | sed 's/ /%20/g')"

OUT="$("$BROWSER" --headless=new --disable-gpu --no-first-run --no-default-browser-check \
  --disable-extensions --user-data-dir="$PROFILE_ARG" --allow-file-access-from-files \
  --virtual-time-budget=60000 --dump-dom "$PAGE?filter=$ENC_FILTER" 2>/dev/null)"
rm -rf "$PROFILE" 2>/dev/null

REPORT="$(printf '%s\n' "$OUT" | sed -n '/=== TEST RESULTS ===/,/=== END ===/p' \
  | sed -e 's/<[^>]*>//g' -e 's/^[[:space:]]*=== TEST/=== TEST/' \
        -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&#39;/'/g" -e 's/&amp;/\&/g')"
if [ -z "$REPORT" ]; then
  echo "Test runner did not finish (no report found). Usually a syntax/import error in a module." >&2
  printf '%s\n' "$OUT" | sed -n '/id="errors"/,/<\/pre>/p' | sed -e 's/<[^>]*>//g' -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e 's/&amp;/\&/g' >&2
  printf '%s\n' "$OUT" | sed -n '/id="results"/,/<\/pre>/p' | sed -e 's/<[^>]*>//g' >&2
  echo "Tip: serve the repo (scripts/serve.ps1) and open /tests/run.html in a browser to see the console." >&2
  exit 1
fi
printf '%s\n' "$REPORT"
printf '%s\n' "$REPORT" | grep -qE '^SUMMARY: [0-9]+ passed, 0 failed' && exit 0
exit 1
