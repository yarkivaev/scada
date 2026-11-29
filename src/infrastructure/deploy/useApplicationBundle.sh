# Source from a protected release job to read its same-pipeline artifact.
scada_bundle_error() {
    printf 'SCADA application bundle unavailable: %s\n' "$1" >&2
    exit 1
}

if [ -n "${SCADA_APP_BUNDLE_TARGET:-}" ]; then
    test "$CI_COMMIT_REF_PROTECTED" = true || scada_bundle_error "expected a protected release tag"
    test -s scada-app.env || scada_bundle_error "missing release record"
    release=$(sed -n 's/^SCADA_APP_BUNDLE_RELEASE_SHA=//p' scada-app.env)
    digest=$(sed -n 's/^SCADA_APP_BUNDLE_SHA256=//p' scada-app.env)
    url=$(sed -n 's/^SCADA_APP_BUNDLE_URL=//p' scada-app.env)
    test "$release" = "$CI_COMMIT_SHA" || scada_bundle_error "release record does not match this commit"
    case "$digest" in
        *[!a-f0-9]*) scada_bundle_error "invalid digest" ;;
    esac
    test "${#digest}" -eq 64 || scada_bundle_error "invalid digest length"
    origin="${SCADA_APP_BUNDLE_PACKAGE_ORIGIN:-https://${CI_GIT_HOST:-$CI_SERVER_HOST}}"
    expected="${origin%/}/api/v4/projects/$CI_PROJECT_ID/packages/generic/scada-app/$release-$digest/scada-app.tar.gz"
    test "$url" = "$expected" || scada_bundle_error "release URL does not match this project, commit and digest"
    export SCADA_APP_BUNDLE_URL="$url" SCADA_APP_BUNDLE_SHA256="$digest"
fi
