# Shared committee bootstrap for the benchmark scripts (sourced, not executed).
#
# Boots an isolated anvil, deploys the bootstrap + mock assets, registers a
# COMMITTEE_SIZE-member committee behind per-node TCP proxies, starts the nodes,
# runs the DKG, and builds ready-to-send ECDSA/Ed25519 sign payloads. Callers
# `source` this file, set any config vars they want to override, then call
# `bench_boot`; afterwards the committee is live and the vars/functions below are
# available. `bench_cleanup` (run on EXIT) tears everything down.
#
# Inter-node latency is simulated by a per-node delay proxy (RTT_MS/2 each way);
# peers reach each other via the registered proxy endpoints, while clients hit a
# node's real port directly. If PROXY_STATS_DIR is set the proxies also meter
# bytes into $PROXY_STATS_DIR/proxy-<i>.bytes.
#
# Config (override before bench_boot):
#   COMMITTEE_SIZE   odd integer >= 3 (default 3)
#   BASE_PORT        first proxy port (default 18080)
#   NODE_PORT_BASE   first real node listen port (default 28080)
#   ANVIL_PORT       anvil JSON-RPC port (default 18545)
#   PROFILE          cargo build profile: debug or release (default release)
#   RUST_LOG         passed to the nodes (default warn)
#   WORKDIR          scratch dir (default tmp/bench/size-<n>)
#   PROXY_STATS_DIR  if set, proxies meter bytes into it

ROOT_DIR="${ROOT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
FOUNDRY_BIN="${FOUNDRY_BIN:-$HOME/.foundry/bin}"
CARGO_BIN="${CARGO_BIN:-$HOME/.cargo/bin}"
FORGE="${FORGE:-$FOUNDRY_BIN/forge}"
CAST="${CAST:-$FOUNDRY_BIN/cast}"
ANVIL="${ANVIL:-$FOUNDRY_BIN/anvil}"
CARGO="${CARGO:-$CARGO_BIN/cargo}"
PROXY_PY="${PROXY_PY:-$ROOT_DIR/scripts/delay_proxy.py}"

COMMITTEE_SIZE="${COMMITTEE_SIZE:-3}"
BASE_PORT="${BASE_PORT:-18080}"
NODE_PORT_BASE="${NODE_PORT_BASE:-28080}"
ANVIL_PORT="${ANVIL_PORT:-18545}"
CHAIN_ID="${CHAIN_ID:-31337}"
RPC_URL="${RPC_URL:-http://127.0.0.1:$ANVIL_PORT}"
MNEMONIC="${MNEMONIC:-test test test test test test test test test test test junk}"
PROFILE="${PROFILE:-release}"
WORKDIR="${WORKDIR:-$ROOT_DIR/tmp/bench/size-$COMMITTEE_SIZE}"
RUST_LOG="${RUST_LOG:-warn}"
PROXY_STATS_DIR="${PROXY_STATS_DIR:-}"

NODE_PIDS=()
PROXY_PIDS=()
ANVIL_PID=""

kill_proxies() {
  for pid in "${PROXY_PIDS[@]:-}"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait "${PROXY_PIDS[@]:-}" 2>/dev/null || true
  PROXY_PIDS=()
}

bench_cleanup() {
  local status=$?
  kill_proxies
  for pid in "${NODE_PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  if [[ -n "$ANVIL_PID" ]] && kill -0 "$ANVIL_PID" 2>/dev/null; then
    kill "$ANVIL_PID" 2>/dev/null || true
  fi
  wait "${NODE_PIDS[@]:-}" "$ANVIL_PID" 2>/dev/null || true
  if [[ $status -ne 0 ]]; then
    echo "bench failed; logs in $WORKDIR" >&2
  fi
}

require_cmd() {
  if [[ ! -x "$1" ]] && ! command -v "$1" >/dev/null 2>&1; then
    echo "missing required command: $1" >&2
    exit 1
  fi
}

lower() { tr '[:upper:]' '[:lower:]' <<<"$1"; }
hex32() { printf '0x%064x' "$1"; }

wait_for_rpc() {
  for _ in $(seq 1 120); do
    "$CAST" chain-id --rpc-url "$RPC_URL" >/dev/null 2>&1 && return
    sleep 0.25
  done
  echo "anvil did not become ready at $RPC_URL" >&2; exit 1
}

wait_for_http() {
  local url="$1"
  for _ in $(seq 1 240); do
    curl -fsS -m 2 "$url" >/dev/null 2>&1 && return
    sleep 0.25
  done
  echo "service did not become ready at $url" >&2; exit 1
}

wait_for_port() {
  local port="$1"
  for _ in $(seq 1 80); do
    if (echo >/dev/tcp/127.0.0.1/"$port") 2>/dev/null; then
      return
    fi
    sleep 0.05
  done
  echo "port $port did not open" >&2; exit 1
}

http_json() {
  local method="$1" url="$2" payload="$3" out="$4" expected="$5" status
  if [[ -n "$payload" ]]; then
    status="$(curl -sS -m 600 -o "$out" -w '%{http_code}' -X "$method" \
      -H 'content-type: application/json' -d "$payload" "$url")"
  else
    status="$(curl -sS -m 600 -o "$out" -w '%{http_code}' -X "$method" "$url")"
  fi
  if [[ "$status" != "$expected" ]]; then
    echo "$method $url -> HTTP $status (expected $expected)" >&2
    cat "$out" >&2 || true; exit 1
  fi
}

timed_post() {
  local url="$1" payload="$2" out="$3" max_time="${4:-600}" result status time
  result="$(curl -sS -f -m "$max_time" -o "$out" \
    -w '%{http_code} %{time_total}' \
    -H 'content-type: application/json' -d "$payload" "$url" 2>/dev/null)" \
    || return 1
  status="${result%% *}"; time="${result##* }"
  [[ "$status" == "200" ]] || return 1
  printf '%s\n' "$time"
}

# start_proxies <per_direction_ms>: (re)start one delay proxy per node. When
# PROXY_STATS_DIR is set each proxy also meters bytes into it.
start_proxies() {
  local per_dir_ms="$1" i stats
  PROXY_PIDS=()
  for i in $(seq 0 $((COMMITTEE_SIZE - 1))); do
    if [[ -n "$PROXY_STATS_DIR" ]]; then
      stats="$PROXY_STATS_DIR/proxy-$i.bytes"
      python3 "$PROXY_PY" "$((BASE_PORT + i))" "$((NODE_PORT_BASE + i))" "$per_dir_ms" "$stats" \
        >"$WORKDIR/proxy-$i.log" 2>&1 &
    else
      python3 "$PROXY_PY" "$((BASE_PORT + i))" "$((NODE_PORT_BASE + i))" "$per_dir_ms" \
        >"$WORKDIR/proxy-$i.log" 2>&1 &
    fi
    PROXY_PIDS+=("$!")
  done
  for i in $(seq 0 $((COMMITTEE_SIZE - 1))); do
    wait_for_port "$((BASE_PORT + i))"
  done
}

# derived_account_id <asset> <path>: on-chain account id of the key derived from
# <path>, per /v1/derived-key. policy_encumbered_account must equal this.
derived_account_id() {
  local asset="$1" path="$2" body
  body="$(jq -cn --arg asset "$(lower "$asset")" --arg enc "$path" \
    '{asset_contract:$asset,encumbered_account:$enc}')"
  curl -sS -m 30 -H 'content-type: application/json' -d "$body" \
    "http://127.0.0.1:$NODE_PORT_BASE/v1/derived-key" | jq -er '.account_id'
}

# build_payload <asset> <path> <message> <policy_account>: a signed /v1/sign body.
# The canonical the spender signs includes policy_encumbered_account in struct order.
build_payload() {
  local asset="$1" path="$2" message="$3" policy="$4" asset_lc canonical user_sig
  asset_lc="$(lower "$asset")"
  canonical="$(jq -cn --arg asset "$asset_lc" --arg enc "$path" --arg message "$message" --arg policy "$policy" \
    '{asset_contract:$asset,encumbered_account:$enc,message:$message,policy_encumbered_account:$policy}')"
  user_sig="$("$CAST" wallet sign --private-key "$SPENDER_PK" "$canonical")"
  jq -cn --arg asset "$asset_lc" --arg enc "$path" --arg message "$message" --arg policy "$policy" --arg user_signature "$user_sig" \
    '{asset_contract:$asset,encumbered_account:$enc,message:$message,policy_encumbered_account:$policy,user_signature:$user_signature}'
}

# bench_boot: build, boot anvil, deploy, register the committee, start nodes,
# run the DKG, and build the sample payloads. Leaves proxies running at delay 0.
bench_boot() {
  if (( COMMITTEE_SIZE < 3 || COMMITTEE_SIZE % 2 == 0 )); then
    echo "COMMITTEE_SIZE must be an odd number >= 3" >&2; exit 1
  fi
  require_cmd "$FORGE"; require_cmd "$CAST"; require_cmd "$ANVIL"
  require_cmd "$CARGO"; require_cmd jq; require_cmd curl; require_cmd python3

  THRESHOLD=$(((COMMITTEE_SIZE + 1) / 2))
  local spender_index="$COMMITTEE_SIZE"

  rm -rf "$WORKDIR"
  mkdir -p "$WORKDIR/deployments" "$WORKDIR/nodes"
  [[ -n "$PROXY_STATS_DIR" ]] && mkdir -p "$PROXY_STATS_DIR"

  echo "[size=$COMMITTEE_SIZE] building ($PROFILE) and forge build"
  if [[ "$PROFILE" == "release" ]]; then
    (cd "$ROOT_DIR" && "$CARGO" build --release >/dev/null)
    BIN="$ROOT_DIR/target/release/crossroads-near-mpc-committee"
  else
    (cd "$ROOT_DIR" && "$CARGO" build >/dev/null)
    BIN="$ROOT_DIR/target/debug/crossroads-near-mpc-committee"
  fi
  (cd "$ROOT_DIR" && "$FORGE" build >/dev/null)

  echo "[size=$COMMITTEE_SIZE] starting anvil"
  "$ANVIL" --host 127.0.0.1 --port "$ANVIL_PORT" --chain-id "$CHAIN_ID" \
    --mnemonic "$MNEMONIC" --accounts "$((COMMITTEE_SIZE + 2))" --silent \
    >"$WORKDIR/anvil.log" 2>&1 &
  ANVIL_PID="$!"
  wait_for_rpc

  local deployer_pk deployer_address
  deployer_pk="$("$CAST" wallet private-key "$MNEMONIC" 0)"
  deployer_address="$("$CAST" wallet address --private-key "$deployer_pk")"
  SPENDER_PK="$("$CAST" wallet private-key "$MNEMONIC" "$spender_index")"
  local spender_address
  spender_address="$("$CAST" wallet address --private-key "$SPENDER_PK")"
  local deploy_json="$WORKDIR/deployments/latest.json"

  echo "[size=$COMMITTEE_SIZE] deploying bootstrap and mock assets"
  (
    cd "$ROOT_DIR"
    DEPLOYER_ADDRESS="$deployer_address" \
    COMMITTEE_THRESHOLD="$THRESHOLD" \
    DEPLOYMENT_PATH="$deploy_json" \
      "$FORGE" script script/E2EDeploy.s.sol:E2EDeploy \
        --rpc-url "$RPC_URL" --broadcast --private-key "$deployer_pk" -q
  )

  local bootstrap verifier
  bootstrap="$(jq -r '.bootstrap' "$deploy_json")"
  verifier="$(jq -r '.verifier' "$deploy_json")"
  ECDSA_ASSET="$(jq -r '.ecdsaAsset' "$deploy_json")"
  ED25519_ASSET="$(jq -r '.ed25519Asset' "$deploy_json")"

  echo "[size=$COMMITTEE_SIZE] registering $COMMITTEE_SIZE members"
  local i
  declare -ga MEMBER_IDS=() ADMIN_PKS=() ADMIN_ADDRS=() ENDPOINTS=()
  for i in $(seq 0 $((COMMITTEE_SIZE - 1))); do
    MEMBER_IDS[$i]="$(hex32 "$((i + 1))")"
    ADMIN_PKS[$i]="$("$CAST" wallet private-key "$MNEMONIC" "$i")"
    ADMIN_ADDRS[$i]="$("$CAST" wallet address --private-key "${ADMIN_PKS[$i]}")"
    ENDPOINTS[$i]="http://127.0.0.1:$((BASE_PORT + i))"
    local bootstrap_pub client_pub digest attestation
    bootstrap_pub="$(hex32 "$((0xB000 + i + 1))")"
    client_pub="$(hex32 "$((0xC000 + i + 1))")"
    digest="$("$CAST" call "$verifier" \
      'attestationDigest(address,bytes32,address,string,bytes32,bytes32)(bytes32)' \
      "$bootstrap" "${MEMBER_IDS[$i]}" "${ADMIN_ADDRS[$i]}" "${ENDPOINTS[$i]}" \
      "$bootstrap_pub" "$client_pub" --rpc-url "$RPC_URL")"
    attestation="$("$CAST" wallet sign --private-key "${ADMIN_PKS[$i]}" --no-hash "$digest")"
    "$CAST" send "$bootstrap" \
      'registerMember(bytes32,string,bytes32,bytes32,bytes)' \
      "${MEMBER_IDS[$i]}" "${ENDPOINTS[$i]}" "$bootstrap_pub" "$client_pub" "$attestation" \
      --private-key "${ADMIN_PKS[$i]}" --rpc-url "$RPC_URL" >/dev/null
  done

  "$CAST" send "$bootstrap" 'closeRegistration()' --private-key "$deployer_pk" --rpc-url "$RPC_URL" >/dev/null
  "$CAST" send "$bootstrap" 'completeBootstrap()' --private-key "$deployer_pk" --rpc-url "$RPC_URL" >/dev/null

  echo "[size=$COMMITTEE_SIZE] starting $COMMITTEE_SIZE committee nodes"
  for i in $(seq 0 $((COMMITTEE_SIZE - 1))); do
    local node_dir="$WORKDIR/nodes/node-$((i + 1))"
    mkdir -p "$node_dir"
    COMMITTEE_LISTEN="127.0.0.1:$((NODE_PORT_BASE + i))" \
    COMMITTEE_SELF_MEMBER_ID="${MEMBER_IDS[$i]}" \
    EVM_RPC_URL="$RPC_URL" \
    BOOTSTRAP_CONTRACT="$bootstrap" \
    ECDSA_ROOT_SHARE_FILE="$node_dir/root-ecdsa.json" \
    ED25519_ROOT_SHARE_FILE="$node_dir/root-ed25519.json" \
    ADMIN_PRIVATE_KEY="${ADMIN_PKS[$i]}" \
    ECDSA_SIGNATURE_KIND="raw32" \
    RUST_LOG="$RUST_LOG" \
      "$BIN" >"$node_dir/service.log" 2>&1 &
    NODE_PIDS+=("$!")
  done
  for i in $(seq 0 $((COMMITTEE_SIZE - 1))); do
    wait_for_http "http://127.0.0.1:$((NODE_PORT_BASE + i))/healthz"
  done

  echo "[size=$COMMITTEE_SIZE] starting per-node proxies (delay=0 for DKG)"
  start_proxies 0

  echo "[size=$COMMITTEE_SIZE] running DKG (ECDSA + Ed25519 roots)"
  for i in $(seq 0 $((THRESHOLD - 1))); do
    http_json POST "http://127.0.0.1:$((NODE_PORT_BASE + i))/v1/bootstrap/init" '{}' \
      "$WORKDIR/bootstrap-$((i + 1)).json" 200
  done
  http_json GET "http://127.0.0.1:$NODE_PORT_BASE/v1/bootstrap/status" '' "$WORKDIR/status.json" 200
  jq -e '.schemes | all(.initialized == true and .root_record_active == true)' \
    "$WORKDIR/status.json" >/dev/null

  ENC_A="$(hex32 0xA11CE)"  # derivation paths
  ENC_B="$(hex32 0xB0B)"
  ECDSA_MESSAGE="$("$CAST" hash-message 'Hello world')"
  ED25519_MESSAGE="0x68656c6c6f2d65643235353139"

  # Authorize and bind the actual derived accounts (account binding rejects the path).
  ECDSA_ACCOUNT="$(derived_account_id "$ECDSA_ASSET" "$ENC_A")"
  ED25519_ACCOUNT="$(derived_account_id "$ED25519_ASSET" "$ENC_B")"
  "$CAST" send "$ECDSA_ASSET" 'setAllowed(address,bytes32,bool)' "$spender_address" "$ECDSA_ACCOUNT" true \
    --private-key "$deployer_pk" --rpc-url "$RPC_URL" >/dev/null
  "$CAST" send "$ED25519_ASSET" 'setAllowed(address,bytes32,bool)' "$spender_address" "$ED25519_ACCOUNT" true \
    --private-key "$deployer_pk" --rpc-url "$RPC_URL" >/dev/null

  ECDSA_PAYLOAD="$(build_payload "$ECDSA_ASSET" "$ENC_A" "$ECDSA_MESSAGE" "$ECDSA_ACCOUNT")"
  ED25519_PAYLOAD="$(build_payload "$ED25519_ASSET" "$ENC_B" "$ED25519_MESSAGE" "$ED25519_ACCOUNT")"
  CLIENT_URL="http://127.0.0.1:$NODE_PORT_BASE/v1/sign"
}
