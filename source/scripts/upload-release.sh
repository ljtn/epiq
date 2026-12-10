#!/bin/sh
# Uploads files to a tag's release, held as a prerelease: upload-release.sh <tag> <file>...
# Retried: one GitHub API error would cost a rebuild and another wait for a runner.

tag="$1"
shift

for file in "$@"; do
	[ -f "$file" ] || {
		echo "No such file: $file" >&2
		exit 1
	}
done

hold() {
	gh release edit "$tag" --prerelease ||
		gh release create "$tag" --prerelease --verify-tag --title "$tag" --notes ''
}

for wait in 5 15 30 60 0; do
	hold && gh release upload "$tag" "$@" --clobber && exit 0
	echo "Upload to $tag failed." >&2
	[ "$wait" = 0 ] || sleep "$wait"
done

exit 1
