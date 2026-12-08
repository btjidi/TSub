# shellcheck shell=sh

address_sync_failure() {
  TSUB_ERROR_CODE=$1
  printf '%s\n' "$TSUB_ERROR_CODE" >"$TSUB_STATE/address-sync.error"
  i18n_log ERROR "$2" "$3"
  return 1
}

address_sync_request() {
  set -- "$1" "$2"
  if [ -n "${TSUB_SYNC_SOCKET:-}" ]; then
    set -- "$1" "$2" --unix-socket "$TSUB_SYNC_SOCKET"
  fi
  if [ -n "${TSUB_SYNC_COMMAND:-}" ]; then
    sync_http=$(curl -sS --connect-timeout 10 --max-time 45 -X POST \
      -H "Authorization: Bearer $TSUB_SYNC_AGENT_TOKEN" -H "X-TSub-Command: $TSUB_SYNC_COMMAND" -H "X-TSub-Lease: $TSUB_SYNC_LEASE" \
      -H 'Content-Type: application/json' --data-binary "@$1" -o "$2" -w '%{http_code}' ${3:+"$3"} ${4:+"$4"} "$sync_url" 2>/dev/null) || return 1
  else
    sync_http=$(curl -sS --connect-timeout 10 --max-time 45 -X POST -H "Authorization: Bearer $sync_token" \
      -H 'Content-Type: application/json' --data-binary "@$1" -o "$2" -w '%{http_code}' "$sync_url" 2>/dev/null) || return 1
  fi
  [ "$sync_http" = 200 ]
}

sync_node_addresses() {
  rm -f "$TSUB_STATE/address-sync.error"
  sync_url=$(kv_get address_sync_url)
  if [ -n "${TSUB_SYNC_SOCKET:-}" ]; then
    sync_url="http://localhost/api/deploy/sync-addresses/$(kv_get deployment_id)"
  fi
  sync_token=''
  if [ -z "${TSUB_SYNC_COMMAND:-}" ]; then
    if b64_decode_file address_sync_token_b64 "$TSUB_TMP/address-sync.token"; then sync_token=$(cat "$TSUB_TMP/address-sync.token"); fi
  fi
  if [ -z "$sync_url" ] || { [ -z "${TSUB_SYNC_COMMAND:-}" ] && [ -z "$sync_token" ]; }; then
    i18n_log WARN '当前配置不支持地址刷新，请更新 Runtime 并执行更新配置；本次沿用原节点同步' 'Update Runtime and configuration to enable address refresh; syncing existing nodes'
    export_nodes && push_snapshot
    return $?
  fi
  sync_revision=$(kv_get config_revision)
  case "$sync_revision" in ''|*[!0-9]*) return 1 ;; esac
  if [ -r "$TSUB_ETC/runtime.conf" ]; then
    sync_installed_revision=$(sed -n 's/^config_revision=//p' "$TSUB_ETC/runtime.conf" | head -n 1)
    if [ "$sync_installed_revision" != "$sync_revision" ]; then
      address_sync_failure address_sync_generation_failed '配置版本不一致，请先更新配置再同步节点' 'Configuration revision mismatch; update configuration before syncing nodes'
      return 1
    fi
  fi
  sync_ipv4=$(curl -4 -fsS --connect-timeout 3 --max-time 5 https://checkip.amazonaws.com 2>/dev/null | tr -d '\r\n ' || true)
  sync_ipv6=$(curl -6 -fsS --connect-timeout 3 --max-time 5 https://api6.ipify.org 2>/dev/null | tr -d '\r\n ' || true)
  case "$sync_ipv4" in *[!0-9.]*|'') sync_ipv4='' ;; esac
  case "$sync_ipv6" in *[!0-9a-fA-F:]*|'') sync_ipv6='' ;; esac
  if [ -z "$sync_ipv4" ] || [ -z "$sync_ipv6" ]; then
    i18n_log WARN '部分地址探测失败，将保留对应旧地址或手动设置' 'Some address probes failed; preserving previous addresses or manual settings'
  fi
  printf '{"configRevision":%s,"addresses":{"ipv4":"%s","ipv6":"%s"}}\n' "$sync_revision" "$sync_ipv4" "$sync_ipv6" >"$TSUB_TMP/address-sync.json"
  if ! address_sync_request "$TSUB_TMP/address-sync.json" "$TSUB_TMP/address-template.conf"; then
    if grep -q '"code"[[:space:]]*:[[:space:]]*"address_probe_failed"' "$TSUB_TMP/address-template.conf" 2>/dev/null; then
      address_sync_failure address_probe_failed '所选模式缺少可用公网地址，已保留旧节点' 'Required public address unavailable; previous nodes preserved'
    else
      address_sync_failure address_sync_generation_failed '地址刷新或节点生成失败，已保留旧节点，请检查地址和配置版本' 'Address refresh or node generation failed; previous nodes preserved; check addresses and configuration revision'
    fi
    return 1
  fi
  sync_original_config=$TSUB_CONFIG
  sync_base_config=$TSUB_CONFIG
  [ ! -r "$TSUB_ETC/runtime.conf" ] || sync_base_config="$TSUB_ETC/runtime.conf"
  sed '/^nodes_b64=/d; /^node_details_b64=/d; /^subscription_hostname=/d; /^subscription_ipv4=/d; /^subscription_ipv6=/d; /^push_server_address=/d; /^server_address_explicit=/d; /^address_sync_warning=/d; /^address_sync_id=/d' "$sync_base_config" >"$TSUB_TMP/address-runtime.conf"
  if grep -Ev '^(nodes_b64|node_details_b64|subscription_hostname|subscription_ipv4|subscription_ipv6|push_server_address|server_address_explicit|address_sync_warning|address_sync_id)=' "$TSUB_TMP/address-template.conf" | grep -q .; then return 1; fi
  cat "$TSUB_TMP/address-template.conf" >>"$TSUB_TMP/address-runtime.conf"
  TSUB_CONFIG="$TSUB_TMP/address-runtime.conf"
  if ! b64_decode_file nodes_b64 "$TSUB_TMP/address-nodes.check" || [ ! -s "$TSUB_TMP/address-nodes.check" ]; then
    TSUB_CONFIG=$sync_original_config
    address_sync_failure address_sync_generation_failed '节点模板无效，已保留旧节点' 'Invalid node template; previous nodes preserved'
    return 1
  fi
  # Export in a child process so a certificate-pin failure can be rolled back.
  for sync_file in nodes.txt node-details.txt; do
    if [ -f "$TSUB_STATE/$sync_file" ]; then cp "$TSUB_STATE/$sync_file" "$TSUB_TMP/$sync_file.backup"; fi
  done
  if ! (export_nodes) || ! atomic_install "$TSUB_CONFIG" "$TSUB_ETC/runtime.conf" 600; then
    for sync_file in nodes.txt node-details.txt; do
      if [ -f "$TSUB_TMP/$sync_file.backup" ]; then cp "$TSUB_TMP/$sync_file.backup" "$TSUB_STATE/$sync_file"; fi
    done
    TSUB_CONFIG=$sync_original_config
    address_sync_failure address_sync_generation_failed '节点导出失败，已保留旧模板' 'Node export failed; previous template preserved'
    return 1
  fi
  TSUB_CONFIG="$TSUB_ETC/runtime.conf"
  printf '{"phase":"commit","configRevision":%s,"syncId":"%s","nodes":[' "$sync_revision" "$(json_escape "$(kv_get address_sync_id)")" >"$TSUB_TMP/address-commit.json"
  sync_separator=''
  while IFS= read -r sync_node; do
    [ -n "$sync_node" ] || continue
    printf '%s"%s"' "$sync_separator" "$(json_escape "$sync_node")" >>"$TSUB_TMP/address-commit.json"
    sync_separator=,
  done <"$TSUB_STATE/nodes.txt"
  printf ']}\n' >>"$TSUB_TMP/address-commit.json"
  if ! address_sync_request "$TSUB_TMP/address-commit.json" "$TSUB_TMP/address-commit.response" || ! push_snapshot; then
    address_sync_failure address_sync_push_failed '新节点已持久化，主控同步失败；请重试同步节点' 'New nodes persisted, but controller synchronization failed; retry node synchronization'
    return 1
  fi
}
