#!/usr/bin/env bash
# Deploys the LangGuard interceptor on an Amazon Bedrock AgentCore Gateway, in one step.
#
# It asks for the values it needs, stores the LangGuard API key in AWS Secrets Manager, gets Terraform if the shell has
# none, and applies the Terraform template. It runs in AWS CloudShell, or in a shell with the AWS CLI v2, curl, unzip
# and python3. Run ./destroy.sh from this directory to remove what it made.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETTINGS="$HERE/.deploy-settings"
TF_VERSION="${TF_VERSION:-1.9.8}"
IAM_WAIT_SECONDS="${IAM_WAIT_SECONDS:-60}"
TEST_MODEL="${TEST_MODEL:-amazon.nova-2-lite-v1:0}"
MAX_APPLY_TRIES=3

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

ask() { # ask <variable> <question> [default]
  local answer
  read -r -p "$2${3:+ [$3]}: " answer
  printf -v "$1" '%s' "${answer:-${3:-}}"
}

for cmd in aws curl unzip python3; do
  command -v "$cmd" >/dev/null || fail "This script needs '$cmd'. AWS CloudShell has all of them."
done

ensure_terraform() {
  if command -v terraform >/dev/null && terraform version -json 2>/dev/null |
    python3 -c 'import json,sys; v=json.load(sys.stdin)["terraform_version"].split("."); sys.exit(0 if (int(v[0]),int(v[1]))>=(1,5) else 1)'; then
    TF="$(command -v terraform)"
    return
  fi
  TF="$HERE/.bin/terraform"
  [[ -x "$TF" ]] && return
  local os arch dir zip
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$(uname -m)" in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "No Terraform download for CPU type $(uname -m)." ;;
  esac
  say "Getting Terraform $TF_VERSION ($os/$arch) into $HERE/.bin"
  dir="$(mktemp -d)"
  zip="terraform_${TF_VERSION}_${os}_${arch}.zip"
  curl -fsSL -o "$dir/$zip" "https://releases.hashicorp.com/terraform/$TF_VERSION/$zip"
  curl -fsSL -o "$dir/SHA256SUMS" "https://releases.hashicorp.com/terraform/$TF_VERSION/terraform_${TF_VERSION}_SHA256SUMS"
  # shortcut: checks the SHA-256 sum from releases.hashicorp.com over HTTPS, not the HashiCorp GPG signature of the sums file.
  (cd "$dir" && grep " $zip\$" SHA256SUMS | { command -v sha256sum >/dev/null && sha256sum -c - || shasum -a 256 -c -; }) >/dev/null ||
    fail "The Terraform download does not match its SHA-256 sum."
  mkdir -p "$HERE/.bin"
  unzip -qo "$dir/$zip" terraform -d "$HERE/.bin"
  rm -rf "$dir"
}

# Retries when the target fails because IAM has not applied the new gateway role policy yet.
tf_apply() { # tf_apply <dir> <terraform args...>
  local dir="$1" log try
  shift
  log="$(mktemp)"
  "$TF" -chdir="$dir" init -input=false >/dev/null
  for ((try = 1; try <= MAX_APPLY_TRIES; try++)); do
    if "$TF" -chdir="$dir" apply -input=false -auto-approve "$@" 2>&1 | tee "$log"; then
      rm -f "$log"
      return
    fi
    if grep -qE 'Failed to discover models|is not authorized to perform|AccessDenied' "$log" && ((try < MAX_APPLY_TRIES)); then
      say "AWS has not applied the new IAM permissions yet. Waiting $IAM_WAIT_SECONDS seconds, then trying again ($((try + 1)) of $MAX_APPLY_TRIES)."
      sleep "$IAM_WAIT_SECONDS"
      continue
    fi
    rm -f "$log"
    fail "Terraform could not apply. Read the error above."
  done
}

wait_gateway_ready() { # wait_gateway_ready <gateway id>
  local status
  for _ in $(seq 1 60); do
    status="$(aws bedrock-agentcore-control get-gateway --region "$REGION" --gateway-identifier "$1" --query status --output text)"
    case "$status" in
      READY) return ;;
      FAILED | *FAILED) fail "The gateway is in state $status. Run: aws bedrock-agentcore-control get-gateway --gateway-identifier $1" ;;
    esac
    sleep 5
  done
  fail "The gateway did not get to READY in 5 minutes."
}

say "AWS account"
aws sts get-caller-identity --query '{Account: Account, Identity: Arn}' --output table ||
  fail "The AWS CLI is not signed in. In CloudShell, sign in to the AWS console first."

REGION_DEFAULT="${AWS_REGION:-$(aws configure get region 2>/dev/null || true)}"
ask REGION "AWS Region of the gateway" "${REGION_DEFAULT:-us-east-1}"
ask NAME "Name for the AWS resources" "langguard-inference"
# iam/deployer-policy.json allows only resources whose name starts with langguard-.
[[ "$NAME" =~ ^langguard-[a-zA-Z0-9-]{1,30}$ ]] || fail "The name must start with langguard- and have only letters, digits and -, 40 characters at most."
ask LANGGUARD_URL "LangGuard URL, for example https://acme.langguard.ai"
LANGGUARD_URL="${LANGGUARD_URL%/}"
[[ "$LANGGUARD_URL" == https://* ]] || fail "The LangGuard URL must start with https://."
ask GATEWAY_ID "ID of an existing gateway to protect (press Enter to create a new gateway)" ""

SECRET_NAME="$NAME-langguard-api-key"
SECRET_ARN="$(aws secretsmanager describe-secret --region "$REGION" --secret-id "$SECRET_NAME" --query ARN --output text 2>/dev/null || true)"
if [[ -n "$SECRET_ARN" ]]; then
  read -r -s -p "LangGuard API key (lgr_...), or press Enter to keep the key in $SECRET_NAME: " API_KEY
else
  read -r -s -p "LangGuard API key (lgr_..., Ingest scope): " API_KEY
fi
echo
[[ -z "$API_KEY" && -n "$SECRET_ARN" ]] || [[ "$API_KEY" == lgr_* ]] || fail "The API key must start with lgr_."

if [[ -n "$GATEWAY_ID" ]]; then
  GATEWAY_JSON="$(mktemp)"
  aws bedrock-agentcore-control get-gateway --region "$REGION" --gateway-identifier "$GATEWAY_ID" --output json >"$GATEWAY_JSON" ||
    fail "Cannot read gateway $GATEWAY_ID in $REGION."
  read -r PROTOCOL AUTHORIZER GATEWAY_ROLE HAS_INTERCEPTOR < <(python3 - "$GATEWAY_JSON" <<'EOF'
import json, sys
g = json.load(open(sys.argv[1]))
print(g.get("protocolType") or "NONE", g.get("authorizerType") or "NONE", g["roleArn"], "yes" if g.get("interceptorConfigurations") else "no")
EOF
  )
  [[ "$HAS_INTERCEPTOR" == no ]] ||
    fail "Gateway $GATEWAY_ID already has an interceptor. A gateway has at most one REQUEST and one RESPONSE interceptor, so LangGuard cannot run next to it."
  if [[ "$PROTOCOL" == MCP ]]; then
    KIND="" POINTS="REQUEST,RESPONSE" WHAT="MCP tool calls (REQUEST and RESPONSE)"
  else
    KIND="inference" POINTS="REQUEST" WHAT="model calls (REQUEST only)"
  fi
  MODE=existing
  echo
  echo "Gateway $GATEWAY_ID: protocol $PROTOCOL, authorizer $AUTHORIZER. LangGuard will check $WHAT."
else
  MODE=new KIND=""
  echo
  echo "A new gateway '$NAME' with the AWS_IAM authorizer and an Amazon Bedrock inference target will be created."
fi

ask GO "Deploy to account $(aws sts get-caller-identity --query Account --output text), Region $REGION? (yes/no)" "no"
[[ "$GO" == yes ]] || fail "Stopped. Nothing was changed."

ensure_terraform

say "Storing the LangGuard API key in Secrets Manager ($SECRET_NAME)"
if [[ -n "$API_KEY" ]]; then
  KEY_FILE="$(umask 077 && mktemp)"
  trap 'rm -f "$KEY_FILE"' EXIT
  printf '%s' "$API_KEY" >"$KEY_FILE"
  unset API_KEY
  if [[ -n "$SECRET_ARN" ]]; then
    aws secretsmanager put-secret-value --region "$REGION" --secret-id "$SECRET_ARN" --secret-string "file://$KEY_FILE" >/dev/null
  else
    SECRET_ARN="$(aws secretsmanager create-secret --region "$REGION" --name "$SECRET_NAME" \
      --description "LangGuard API key for the AgentCore gateway interceptor" \
      --secret-string "file://$KEY_FILE" --query ARN --output text)"
  fi
  rm -f "$KEY_FILE"
fi

cat >"$SETTINGS" <<EOF
MODE=$MODE
REGION=$REGION
NAME=$NAME
LANGGUARD_URL=$LANGGUARD_URL
SECRET_ARN=$SECRET_ARN
GATEWAY_ID=$GATEWAY_ID
EOF

if [[ "$MODE" == new ]]; then
  say "Creating the gateway, the target and the interceptor (about 3 minutes)"
  tf_apply "$HERE/examples/inference-gateway" \
    -var "region=$REGION" -var "name=$NAME" \
    -var "langguard_url=$LANGGUARD_URL" -var "langguard_api_key_secret_arn=$SECRET_ARN" \
    -var "iam_propagation_wait=${IAM_WAIT_SECONDS}s"
  GATEWAY_ID="$("$TF" -chdir="$HERE/examples/inference-gateway" output -raw gateway_id)"
  INFERENCE_URL="$("$TF" -chdir="$HERE/examples/inference-gateway" output -raw anthropic_bedrock_base_url)"
  sed -i.bak "s/^GATEWAY_ID=.*/GATEWAY_ID=$GATEWAY_ID/" "$SETTINGS" && rm -f "$SETTINGS.bak"
else
  say "Creating the interceptor function"
  # The terraform module has no region variable: its AWS provider reads AWS_REGION.
  AWS_REGION="$REGION" tf_apply "$HERE/terraform" \
    -var "function_name=$NAME-interceptor" \
    -var "langguard_url=$LANGGUARD_URL" -var "langguard_api_key_secret_arn=$SECRET_ARN" \
    -var "gateway_role_arn=$GATEWAY_ROLE" -var "gateway_authorizer_type=$AUTHORIZER" -var "gateway_kind=$KIND"
  FUNCTION_ARN="$("$TF" -chdir="$HERE/terraform" output -raw function_arn)"
  say "Adding the interceptor to gateway $GATEWAY_ID"
  UPDATE_JSON="$(mktemp)"
  python3 - "$GATEWAY_JSON" "$FUNCTION_ARN" "$POINTS" >"$UPDATE_JSON" <<'EOF'
import json, sys
g = json.load(open(sys.argv[1]))
keep = ["name", "description", "roleArn", "protocolType", "protocolConfiguration", "authorizerType",
        "authorizerConfiguration", "kmsKeyArn", "policyEngineConfiguration", "exceptionLevel"]
update = {k: g[k] for k in keep if g.get(k) is not None}
update["gatewayIdentifier"] = g["gatewayId"]
update["interceptorConfigurations"] = [{
    "interceptor": {"lambda": {"arn": sys.argv[2]}},
    "interceptionPoints": sys.argv[3].split(","),
    "inputConfiguration": {"passRequestHeaders": True},
}]
print(json.dumps(update))
EOF
  aws bedrock-agentcore-control update-gateway --region "$REGION" --cli-input-json "file://$UPDATE_JSON" >/dev/null
  wait_gateway_ready "$GATEWAY_ID"
  INFERENCE_URL="$(aws bedrock-agentcore-control get-gateway --region "$REGION" --gateway-identifier "$GATEWAY_ID" --query gatewayUrl --output text)"
  INFERENCE_URL="${INFERENCE_URL%/}"
  INFERENCE_URL="${INFERENCE_URL%/mcp}/inference"
fi

say "Done. LangGuard now checks the calls on gateway $GATEWAY_ID."

if [[ "$MODE" == new || "$KIND" == inference ]]; then
  cat <<EOF

Test call with $TEST_MODEL (no Anthropic model access needed):

  aws bedrock-runtime converse --region $REGION \\
    --endpoint-url '$INFERENCE_URL' \\
    --model-id '$TEST_MODEL' \\
    --messages '[{"role":"user","content":[{"text":"Say hello in five words."}]}]'

Claude Code (Anthropic models only) uses these settings:

  export CLAUDE_CODE_USE_BEDROCK=1
  export AWS_REGION=$REGION
  export ANTHROPIC_BEDROCK_BASE_URL='$INFERENCE_URL'
EOF
  ask TEST_NOW "Send the test call now? (yes/no)" "yes"
  if [[ "$TEST_NOW" == yes ]]; then
    aws bedrock-runtime converse --region "$REGION" --endpoint-url "$INFERENCE_URL" --model-id "$TEST_MODEL" \
      --messages '[{"role":"user","content":[{"text":"Say hello in five words."}]}]' \
      --query 'output.message.content[0].text' --output text ||
      echo "The test call failed. Read the error above, and the log group /aws/lambda/$NAME-interceptor."
  fi
fi

echo
echo "The settings are in $SETTINGS. Keep this directory: ./destroy.sh needs it and the Terraform state in it."
