#!/bin/bash
# XcodeGen recreates Wardrobe.xcodeproj, which is gitignored. Xcode Cloud
# disables automatic package resolution and needs the app lockfile inside
# that generated project. WardrobeKit/Package.resolved only pins ios-shared.
set -euo pipefail

ios_dir=$(cd "$(dirname "$0")/.." && pwd)
src="$ios_dir/Package.resolved"
workspace="$ios_dir/Wardrobe.xcodeproj/project.xcworkspace"
dest_dir="$workspace/xcshareddata/swiftpm"

[[ -f "$src" ]] || { echo "Missing $src" >&2; exit 1; }
[[ -d "$workspace" ]] || { echo "Generate Wardrobe.xcodeproj before installing Package.resolved" >&2; exit 1; }

mkdir -p "$dest_dir"
cp "$src" "$dest_dir/Package.resolved"
