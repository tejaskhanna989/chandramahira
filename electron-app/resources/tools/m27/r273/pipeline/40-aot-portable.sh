#!/bin/bash
# Step 40 without Apple tools (Linux build host): the same arm64e -> x86_64 recompiles as 40-aot.sh (aot_targets.txt), with the same
# outputs ($WORK/aot/<flattened path>.x86 signed ad hoc with the input's identifier and entitlements, $WORK/aot/list.tsv, the
# MenuBarAgent bundle resources), but no codesign, lipo, ld or Mac /System:
#   - the arm64e inputs come from SRC_ROOT, an extracted 27.3 system tree laid out like / on a Mac
#     ($SRC_ROOT/System/Library/CoreServices/Dock.app/...). Default $WORK/root27.
#   - m27aot runs with --portable: clang compiles the lifted code without an SDK, the runtime objects are the
#     prebuilt ones in $AOT_RT_OBJS (default $WORK/prebuilt/rt; made once by `m27aot --build-rt DIR`, on macOS or with
#     --sdkfree on Linux, see aot/rt/sdkfree/README), the objects are merged and signed by m27aot itself.
#   - entitlements and identifier are read by m27aot from the input's signature (--dump-ents, --dump-ident), and the
#     "thin x86_64" check is m27aot --arch, instead of `codesign -d` and `lipo -archs`.
# Needs: bash, tar, find, cargo (or M27AOT=path of a built m27aot), clang >= 17 (M27AOT_CC selects one). Runs on macOS too.
set -euo pipefail
. "$(dirname "$0")/config.sh"
: "${SRC_ROOT:=$WORK/root27}"
: "${AOT_RT_OBJS:=$WORK/prebuilt/rt}"
AJOBS=${AOT_JOBS:-$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo "$JOBS")}
O=$WORK/aot; mkdir -p "$O"
[ -d "$SRC_ROOT/System/Library/CoreServices" ] || die "SRC_ROOT=$SRC_ROOT is not an extracted 27.3 system tree (no System/Library/CoreServices)"
for f in aot_rt.c.o aot_abi.c.o aot_x86.s.o; do
	[ -f "$AOT_RT_OBJS/$f" ] || die "missing prebuilt runtime object $AOT_RT_OBJS/$f (m27aot --build-rt $AOT_RT_OBJS [--sdkfree], see $AOT_DIR/rt/sdkfree/README)"
done
if [ -n "${M27AOT:-}" ]; then
	AOT=$M27AOT
else
	command -v cargo > /dev/null || die "set M27AOT to a built m27aot, or install cargo (rustup, rustc >= 1.75)"
	log "building m27aot ($AOT_DIR)"
	( cd "$AOT_DIR" && CARGO_TARGET_DIR=$WORK/aot-target cargo build --release -q )
	AOT=$WORK/aot-target/release/m27aot
fi
[ -x "$AOT" ] || die "no m27aot at $AOT"
CS=System/Library/CoreServices
# the targets: aot_targets.txt (shared with build_root.py, which puts no Tahoe stand-in at these paths)
TARGETS=(); while IFS= read -r l; do case $l in ''|'#'*) ;; *) TARGETS+=("$l");; esac; done < "$P/aot_targets.txt"
bootlog_targets "$SRC_ROOT"
: > "$O/list.tsv.tmp"
for rel in "${TARGETS[@]}"; do
	n=$(printf %s "$rel" | tr -c 'A-Za-z0-9._-' _); src=$SRC_ROOT/$rel
	# Upstream main drifts: a new target may live in a runtime cryptex (System/Cryptexes/App) that the
	# portable pipeline does not extract into SRC_ROOT. It is not part of the root we build, so skip it.
	[ -f "$src" ] || { log "aot: skipping $rel (not in SRC_ROOT: runtime cryptex or removed upstream)"; continue; }
	if [ -f "$O/$n.x86" ] && [ "$O/$n.x86" -nt "$AOT" ] && [ "$O/$n.x86" -nt "$src" ] && [ "$O/$n.x86" -nt "$AOT_RT_OBJS/rt.stamp" ]; then
		log "aot $n: up to date"
	else
		log "aot $n"
		"$AOT" --dump-ents "$src" > "$O/$n.ents" 2>/dev/null || true
		E=(); [ -s "$O/$n.ents" ] && E=(--entitlements "$O/$n.ents")
		rm -rf "$O/$n.work"
		"$AOT" "$src" -o "$O/$n.x86.tmp" --work "$O/$n.work" --jobs "$AJOBS" --portable --rt-objs "$AOT_RT_OBJS" ${E[@]+"${E[@]}"} > "$O/$n.log" 2>&1 \
			|| { tail -20 "$O/$n.log"; die "m27aot failed for $n (log $O/$n.log)"; }
		mv -f "$O/$n.x86.tmp" "$O/$n.x86"
		rm -rf "$O/$n.work"
	fi
	[ "$("$AOT" --arch "$O/$n.x86")" = x86_64 ] || die "$n.x86 is not thin x86_64"
	printf '%s\t%s\n' "$rel" "$n.x86" >> "$O/list.tsv.tmp"
done
mv "$O/list.tsv.tmp" "$O/list.tsv"
# weaken what the x86 dyld cache the root ships lacks (importcheck.py); it re-signs through the portable codesign shim
SRC_ROOT=$SRC_ROOT M27AOT=$AOT PATH="$P/portable/bin:$PATH" python3 "$M27T/importcheck.py" aot "$O" > "$O/importcheck.log" 2> "$O/importcheck.err" \
	|| { cat "$O/importcheck.err" >&2; die "importcheck failed"; }
cat "$O/importcheck.err" >&2
# MenuBarAgent.app resources (Info.plist, PkgInfo, Assets.car, loctables, version.plist): from SRC_ROOT, as is
[ -d "$SRC_ROOT/$CS/MenuBarAgent.app" ] || die "missing in SRC_ROOT: $CS/MenuBarAgent.app"
rm -rf "$O/MenuBarAgent.app"; mkdir -p "$O/MenuBarAgent.app"
( cd "$SRC_ROOT/$CS/MenuBarAgent.app" && find . -type f ! -path ./Contents/MacOS/MenuBarAgent ! -path './Contents/_CodeSignature/*' -print0 \
	| tar -cf - --null -T - ) | tar -xf - -C "$O/MenuBarAgent.app"
log "aot: $(wc -l < "$O/list.tsv") binaries in $O"
