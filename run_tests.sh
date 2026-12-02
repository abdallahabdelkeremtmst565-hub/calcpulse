#!/bin/sh
# Three parts run in parallel (separate ports and temp files); the timing-sensitive part runs alone afterwards. Fails if any part fails.
D=$(mktemp -d "${TMPDIR:-/tmp}/cp-tests.XXXXXX") || exit 1
trap 'rm -rf "$D"' EXIT
node --no-warnings --experimental-sqlite test.mjs > "$D/1.out" 2>&1 & P1=$!
node --no-warnings --experimental-sqlite test-late.mjs > "$D/2.out" 2>&1 & P2=$!
node --no-warnings --experimental-sqlite test-late2.mjs > "$D/3.out" 2>&1 & P3=$!
wait $P1; R1=$?; wait $P2; R2=$?; wait $P3; R3=$?
node --no-warnings --experimental-sqlite test-timing.mjs > "$D/4.out" 2>&1; R4=$?
for n in 1 2 3 4; do echo "== part $n"; cat "$D/$n.out"; done
[ $R1 -eq 0 ] && [ $R2 -eq 0 ] && [ $R3 -eq 0 ] && [ $R4 -eq 0 ]
