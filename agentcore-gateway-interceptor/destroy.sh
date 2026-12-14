#!/usr/bin/env bash
# Removes what ./deploy.sh made. On a gateway that existed before, it removes the interceptor from the gateway and
# deletes the interceptor function; the gateway stays.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETTINGS="$HERE/.deploy-settings"

fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[[ -f "$SETTINGS" ]] || fail "No $SETTINGS. Run this script in the directory where you ran ./deploy.sh."
MODE="" REGION="" NAME="" LANGGUARD_URL="" SECRET_ARN="" GATEWAY_ID=""
while IFS='=' read -r key value; do
  case "$key" in
    MODE | REGION | NAME | LANGGUARD_URL | SECRET_ARN | GATEWAY_ID) printf -v "$key" '%s' "$value" ;;
  esac
done <"$SETTINGS"

TF="$(command -v terraform || echo "$HERE/.bin/terraform")"
[[ -x "$TF" ]] || fail "Terraform is not found. Run ./deploy.sh again first, or put terraform on the PATH."

echo "This removes the LangGuard interceptor ($MODE gateway $GATEWAY_ID, Region $REGION)."
[[ "$MODE" == new ]] && echo "It also DELETES gateway $GATEWAY_ID and its target."
read -r -p "Continue? (yes/no) [no]: " go
[[ "$go" == yes ]] || fail "Stopped. Nothing was changed."

if [[ "$MODE" == new ]]; then
  "$TF" -chdir="$HERE/examples/inference-gateway" destroy -input=false -auto-approve \
    -var "region=$REGION" -var "name=$NAME" \
    -var "langguard_url=$LANGGUARD_URL" -var "langguard_api_key_secret_arn=$SECRET_ARN"
else
  gateway_json="$(mktemp)"
  update_json="$(mktemp)"
  aws bedrock-agentcore-control get-gateway --region "$REGION" --gateway-identifier "$GATEWAY_ID" --output json >"$gateway_json"
  python3 - "$gateway_json" >"$update_json" <<'EOF'
import json, sys
g = json.load(open(sys.argv[1]))
keep = ["name", "description", "roleArn", "protocolType", "protocolConfiguration", "authorizerType",
        "authorizerConfiguration", "kmsKeyArn", "policyEngineConfiguration", "exceptionLevel"]
update = {k: g[k] for k in keep if g.get(k) is not None}
update["gatewayIdentifier"] = g["gatewayId"]
update["interceptorConfigurations"] = []
print(json.dumps(update))
EOF
  aws bedrock-agentcore-control update-gateway --region "$REGION" --cli-input-json "file://$update_json" >/dev/null ||
    fail "Could not remove the interceptor from gateway $GATEWAY_ID. Remove it in the AgentCore console, then run this script again."
  echo "Removed the interceptor from gateway $GATEWAY_ID."
  AWS_REGION="$REGION" "$TF" -chdir="$HERE/terraform" destroy -input=false -auto-approve \
    -var "function_name=$NAME-interceptor" \
    -var "langguard_url=$LANGGUARD_URL" -var "langguard_api_key_secret_arn=$SECRET_ARN"
fi

read -r -p "Delete the API key secret too? (yes/no) [yes]: " delete_secret
if [[ "${delete_secret:-yes}" == yes ]]; then
  aws secretsmanager delete-secret --region "$REGION" --secret-id "$SECRET_ARN" --force-delete-without-recovery >/dev/null
  echo "Deleted the secret. Revoke the API key in LangGuard too."
fi
rm -f "$SETTINGS"
echo "Done."
