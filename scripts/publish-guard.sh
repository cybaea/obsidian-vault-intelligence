#!/usr/bin/env bash
# Publish guard for .github/workflows/release.yml.
#
# Prints the resolved tag on stdout and exits 0 when the release may be published;
# otherwise prints an ::error:: annotation and exits non-zero. Diagnostics go to
# stderr so the caller can capture the tag with $( ... ).
#
# Environment: GH_REPO, GH_TOKEN, GITHUB_REF, GITHUB_REF_TYPE, GITHUB_SHA,
# INPUT_TAG (empty unless dispatched), RUNNER_TEMP.
set -euo pipefail

die() {
    echo "::error::$1" >&2
    exit 1
}

# 1. Resolve the tag once. GITHUB_REF_TYPE distinguishes a tag push from a dispatch
#    without string-matching refs.
if [ "${GITHUB_REF_TYPE:-}" = "tag" ]; then
    tag="${GITHUB_REF#refs/tags/}"
elif [ -n "${INPUT_TAG:-}" ]; then
    tag="${INPUT_TAG}"
else
    tag="$(jq -er .version manifest.json)" || die "manifest.json has no string .version field."
fi

# 2. A tag beginning with "-" would be parsed by gh as a flag, and a non-version tag
#    has no business becoming a release. Prerelease and build-metadata suffixes are
#    separate groups, so 1.2.3-rc.1+build.5 passes and 1.2.3-+x does not, and the
#    leading [0-9] is what keeps a dash-prefixed tag away from gh's flag parser. A
#    leading zero (09.10.2) also passes: harmless, since the tag must already exist
#    and must point at the commit this run built (step 3).
if ! [[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
    die "Refusing to publish: '${tag}' is not a semver tag (x.y.z, optionally -prerelease+build)."
fi

# 3. Fail closed when the tag does not point at the commit this run built. This is
#    what makes workflow_dispatch safe.
tag_sha="$(gh api "repos/${GH_REPO}/commits/${tag}" --jq .sha)" ||
    die "Tag ${tag} does not exist, or the token cannot read it."
[ "$tag_sha" = "${GITHUB_SHA}" ] ||
    die "Tag ${tag} points at ${tag_sha} but this run built ${GITHUB_SHA}. Dispatch from the tag, or cut a new version."

# 4. The manifest and the tag must agree, so a mismatched artifact set cannot publish.
manifest_version="$(jq -er .version manifest.json)" ||
    die "manifest.json has no string .version field."
[ "$manifest_version" = "$tag" ] ||
    die "manifest.json declares ${manifest_version} but the tag is ${tag}."

# 5. Every asset must be present before anything is created.
for asset in main.js manifest.json styles.css vault-intelligence.intoto.jsonl; do
    [ -f "$asset" ] || die "Missing ${asset} after artifact download."
done

# 6. Refuse to touch an existing release. The tags endpoint returns *published*
#    releases only, so drafts have to come from the list endpoint, which includes
#    them only for a token with push access — the reason this job holds
#    contents: write. A failure here is a real failure, never evidence that no
#    release exists.
#    RUNNER_TEMP is always set in Actions; the fallback below keeps the script
#    runnable by hand, which is when a guard most wants to be exercised.
: "${RUNNER_TEMP:=$(mktemp -d)}"
releases="${RUNNER_TEMP}/releases.json"
gh api --paginate --slurp "repos/${GH_REPO}/releases?per_page=100" >"$releases" ||
    die "Could not list releases for ${GH_REPO}."
existing="$(jq -c --arg t "$tag" '[.[][]] | map(select(.tag_name == $t)) | last // empty' "$releases")"
if [ -n "$existing" ]; then
    is_draft="$(jq -r .draft <<<"$existing")"
    is_immutable="$(jq -r .immutable <<<"$existing")"
    if [ "$is_immutable" = "true" ]; then
        die "Release ${tag} is published and immutable and cannot be replaced. Cut a new patch version."
    elif [ "$is_draft" = "true" ]; then
        die "A draft release for ${tag} exists (an upload failure whose cleanup also failed, a manual draft, or older tooling). Delete it with 'gh release delete ${tag} --yes', then re-run."
    else
        die "Release ${tag} is already published. Releases are never overwritten; cut a new patch version."
    fi
fi

echo "No release exists for ${tag} yet; continuing." >&2
printf '%s\n' "$tag"
