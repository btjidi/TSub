#!/bin/sh
# shellcheck disable=SC2034 # Variables are consumed by sourced Runtime functions.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/../.." && pwd)
. "$ROOT/runtime/v2/modules/00-common.sh"
. "$ROOT/runtime/v2/modules/30-provider.sh"
. "$ROOT/runtime/v2/modules/37-address-sync.sh"
TEST_TMP=$(mktemp -d)
trap 'rm -rf "$TEST_TMP"' EXIT HUP INT TERM
TSUB_ETC="$TEST_TMP/etc"
TSUB_STATE="$TEST_TMP/state"
TSUB_TMP="$TEST_TMP/tmp"
mkdir -p "$TSUB_ETC" "$TSUB_STATE" "$TSUB_TMP"
TSUB_CONFIG="$TSUB_ETC/runtime.conf"
old_node='vless://test@1.1.1.1:443#test'
new_node='vless://test@8.8.4.4:443#test'
printf 'config_revision=1\naddress_sync_url=https://controller.example/api/deploy/sync-addresses/test\naddress_sync_token_b64=dGVzdA==\nnodes_b64=%s\nnode_details_b64=%s\n' \
  "$(printf '%s\n' "$old_node" | base64 | tr -d '\n')" "$(printf '%s\n' "$old_node" | base64 | tr -d '\n')" >"$TSUB_CONFIG"
cp "$TSUB_CONFIG" "$TEST_TMP/original.conf"
i18n_log() { :; }
replace_runtime_secrets() { :; }
apply_exported_certificate_pin() { [ "$pin_failure" = false ]; }
push_snapshot() { [ "$push_failure" = false ]; }
curl() {
  case "$1" in -4) printf '8.8.4.4\n' ;; -6) return 1 ;; *) return 1 ;; esac
}
address_sync_request() {
  if grep -q '"phase":"commit"' "$1"; then
    grep -q '"syncId":"test-sync"' "$1"
    grep -q '8.8.4.4:443' "$1"
    printf '{}' >"$2"
    return 0
  fi
  [ "$request_failure" = false ] || return 1
  printf 'nodes_b64=%s\nnode_details_b64=%s\nsubscription_hostname=8.8.4.4\nsubscription_ipv4=8.8.4.4\nsubscription_ipv6=\npush_server_address=8.8.4.4\nserver_address_explicit=false\naddress_sync_id=test-sync\naddress_sync_warning=address_probe_partial\n' \
    "$(printf '%s\n' "$new_node" | base64 | tr -d '\n')" "$(printf '%s\n' "$new_node" | base64 | tr -d '\n')" >"$2"
}
pin_failure=false push_failure=false request_failure=false
export_nodes
request_failure=true
if sync_node_addresses; then exit 1; fi
cmp "$TSUB_CONFIG" "$TEST_TMP/original.conf"
grep -q '1.1.1.1' "$TSUB_STATE/nodes.txt"
request_failure=false pin_failure=true
if sync_node_addresses; then exit 1; fi
cmp "$TSUB_CONFIG" "$TEST_TMP/original.conf"
grep -q '1.1.1.1' "$TSUB_STATE/nodes.txt"
pin_failure=false
sync_node_addresses
grep -q '8.8.4.4' "$TSUB_STATE/nodes.txt"
# Later exports must read the persisted new template.
export_nodes
grep -q '8.8.4.4' "$TSUB_STATE/nodes.txt"
! grep -q '1.1.1.1' "$TSUB_STATE/nodes.txt"
push_failure=true
if sync_node_addresses; then exit 1; fi
grep -q address_sync_push_failed "$TSUB_STATE/address-sync.error"
grep -q '8.8.4.4' "$TSUB_STATE/nodes.txt"
printf 'address sync: passed\n'

# Exercise the production request helper with a local executor lease.
. "$ROOT/runtime/v2/modules/37-address-sync.sh"
curl() {
  printf '%s\n' "$@" >"$TEST_TMP/request-args"
  printf '%s' "$test_http_status"
}
TSUB_SYNC_COMMAND=test-command TSUB_SYNC_LEASE=test-lease TSUB_SYNC_AGENT_TOKEN=test-agent
TSUB_SYNC_SOCKET=/run/tsub/controller.sock
sync_url=http://localhost/api/deploy/sync-addresses/test
test_http_status=200
address_sync_request "$TSUB_TMP/address-sync.json" "$TSUB_TMP/response"
grep -q '^--unix-socket$' "$TEST_TMP/request-args"
grep -q '^/run/tsub/controller.sock$' "$TEST_TMP/request-args"
grep -q '^X-TSub-Lease: test-lease$' "$TEST_TMP/request-args"
test_http_status=409
if address_sync_request "$TSUB_TMP/address-sync.json" "$TSUB_TMP/response"; then exit 1; fi
printf 'address sync local transport: passed\n'
