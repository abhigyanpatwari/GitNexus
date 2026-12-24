#!/usr/bin/env bash
# Sourced in build steps so child installers inherit the extra trust roots.
if [[ -s /run/secrets/NODE_EXTRA_CA_CERTS ]]; then
    build_ca_bundle=$(mktemp) || return 1
    trap 'rm -f "$build_ca_bundle"' EXIT
    cat /etc/ssl/certs/ca-certificates.crt /run/secrets/NODE_EXTRA_CA_CERTS > "$build_ca_bundle" || return 1
    export CURL_CA_BUNDLE="$build_ca_bundle"
    export SSL_CERT_FILE="$build_ca_bundle"
    export NODE_EXTRA_CA_CERTS=/run/secrets/NODE_EXTRA_CA_CERTS
fi
