#!/usr/bin/env python3
"""Deploy the CI-verified wallet Lambda package through a guarded CFN change set."""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import re
import sys
from pathlib import Path

REGION = "us-east-1"
ACCOUNT = "535182441609"
API_ID = "rhp4rjefsk"
STACK_NAME = "pdao-wallet-beta-backend"
FUNCTION_NAME = "pdao-wallet-beta-api"
BUCKET = "pdao-wallet-prod"
PREFIX = "codex-evm-lifi-20261126"
CHANGE_SET_PREFIX = "wallet-api-"
RETIRED_AMPLIFY_ORIGINS = {
    "https://main.d1yr54h1b2l04l.amplifyapp.com",
    "https://main.d2iwf2bo6lci0r.amplifyapp.com",
}
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
STABLE_STACK_STATUSES = (
    "CREATE_COMPLETE",
    "UPDATE_COMPLETE",
    "UPDATE_ROLLBACK_COMPLETE",
)


def artifact_identity(archive: bytes) -> tuple[str, str, str]:
    digest = hashlib.sha256(archive).digest()
    hex_digest = digest.hex()
    return (
        hex_digest,
        base64.b64encode(digest).decode("ascii"),
        f"{PREFIX}/wallet-api-bundle-{hex_digest}.zip",
    )


def allowed_change_set(
    changes: list[dict],
    *,
    allow_evm_rpc_route: bool = False,
    allow_market_top_prices_route: bool = False,
    allow_public_jupiter_trade: bool = False,
    allow_supply_routes: bool = False,
    allow_retired_amplify_cors_pruning: bool = False,
) -> bool:
    """Allow Lambda Code, its direct API URI, and explicitly reviewed route additions.

    CloudFormation may report a Lambda Code update as multiple change records
    for the same logical resource (for example, S3Key and object version). All
    records must still be confined to the reviewed Code property.
    """
    grouped: dict[str, list[dict]] = {}
    for change in changes:
        resource = change.get("ResourceChange", {})
        logical_id = resource.get("LogicalResourceId")
        if not logical_id:
            return False
        grouped.setdefault(logical_id, []).append(change)

    expected_resources = {"WalletFunction", "WalletIntegration"}
    allowed_route_ids = set()
    if allow_evm_rpc_route:
        allowed_route_ids.add("PostEvmTradeRpcRoute")
    if allow_market_top_prices_route:
        allowed_route_ids.add("PostMarketTopPricesRoute")
    if allow_retired_amplify_cors_pruning:
        allowed_route_ids.add("WalletHttpApi")
    if allow_public_jupiter_trade:
        allowed_route_ids.update({
            "PostJupiterTradeRpcPublicRoute",
            "PostJupiterApiPublicRoute",
        })
    if allow_supply_routes:
        allowed_route_ids.update({
            "GetPdaoTotalSupplyRoute",
            "GetPdaoCirculatingSupplyRoute",
        })
    allowed_resources = expected_resources | allowed_route_ids
    if allow_public_jupiter_trade:
        allowed_resources.update({"JupiterPublicRateLimitTable", "WalletApiRole"})
    if not expected_resources.issubset(grouped) or not set(grouped).issubset(allowed_resources):
        return False
    public_route_ids = {"PostJupiterTradeRpcPublicRoute", "PostJupiterApiPublicRoute"}
    if set(grouped) & public_route_ids and not {
        "JupiterPublicRateLimitTable", "WalletApiRole",
    }.issubset(grouped):
        return False
    if not (set(grouped) & public_route_ids) and set(grouped) & {
        "JupiterPublicRateLimitTable", "WalletApiRole",
    }:
        return False

    function_changes = grouped["WalletFunction"]
    if not function_changes:
        return False
    for function in function_changes:
        resource = function.get("ResourceChange", {})
        details = resource.get("Details", [])
        allowed_function_properties = {"Code"}
        if allow_public_jupiter_trade:
            allowed_function_properties.update({"Environment", "Role"})
        if (
            function.get("Type") != "Resource"
            or resource.get("Action") != "Modify"
            or resource.get("ResourceType") != "AWS::Lambda::Function"
            or resource.get("Replacement") not in ("False", False)
            or resource.get("Scope") != ["Properties"]
            or not details
            or not any(detail.get("Target", {}).get("Name") == "Code" for detail in details)
            or any(
                detail.get("Target", {}).get("Attribute") != "Properties"
                or detail.get("Target", {}).get("Name") not in allowed_function_properties
                or detail.get("Target", {}).get("RequiresRecreation") != "Never"
                for detail in details
            )
        ):
            return False

    integration_changes = grouped["WalletIntegration"]
    if len(integration_changes) != 1:
        return False
    integration = integration_changes[0]
    resource = integration.get("ResourceChange", {})
    details = resource.get("Details", [])
    valid_integration = (
        integration.get("Type") == "Resource"
        and resource.get("Action") == "Modify"
        and resource.get("ResourceType") == "AWS::ApiGatewayV2::Integration"
        and resource.get("Replacement") in ("False", False)
        and resource.get("Scope") == ["Properties"]
        and len(details) == 1
        and details[0].get("Target", {}).get("Attribute") == "Properties"
        and details[0].get("Target", {}).get("Name") == "IntegrationUri"
        and details[0].get("Target", {}).get("RequiresRecreation") == "Never"
    )
    if not valid_integration:
        return False
    if "WalletApiRole" in grouped:
        role_changes = grouped["WalletApiRole"]
        role_resource = role_changes[0].get("ResourceChange", {}) if len(role_changes) == 1 else {}
        role_details = role_resource.get("Details", [])
        if not (
            allow_public_jupiter_trade
            and len(role_changes) == 1
            and role_changes[0].get("Type") == "Resource"
            and role_resource.get("Action") == "Modify"
            and role_resource.get("ResourceType") == "AWS::IAM::Role"
            and role_resource.get("Replacement") in ("False", False)
            and role_resource.get("Scope") == ["Properties"]
            and role_details
            and all(
                detail.get("Target", {}).get("Attribute") == "Properties"
                and detail.get("Target", {}).get("Name") == "Policies"
                and detail.get("Target", {}).get("RequiresRecreation") == "Never"
                for detail in role_details
            )
        ):
            return False
    if "JupiterPublicRateLimitTable" in grouped:
        table_changes = grouped["JupiterPublicRateLimitTable"]
        table_resource = table_changes[0].get("ResourceChange", {}) if len(table_changes) == 1 else {}
        if not (
            allow_public_jupiter_trade
            and len(table_changes) == 1
            and table_changes[0].get("Type") == "Resource"
            and table_resource.get("Action") == "Add"
            and table_resource.get("ResourceType") == "AWS::DynamoDB::Table"
            and table_resource.get("Replacement") in ("False", False, None)
        ):
            return False
    for route_id in allowed_route_ids:
        if route_id not in grouped:
            continue
        routes = grouped[route_id]
        if route_id == "WalletHttpApi":
            api_resource = routes[0].get("ResourceChange", {}) if len(routes) == 1 else {}
            details = api_resource.get("Details", [])
            if not (
                len(routes) == 1
                and routes[0].get("Type") == "Resource"
                and api_resource.get("Action") == "Modify"
                and api_resource.get("ResourceType") == "AWS::ApiGatewayV2::Api"
                and api_resource.get("Replacement") in ("False", False)
                and api_resource.get("Scope") == ["Properties"]
                and len(details) == 1
                and details[0].get("Target", {}).get("Attribute") == "Properties"
                and details[0].get("Target", {}).get("Name") == "CorsConfiguration"
                and details[0].get("Target", {}).get("RequiresRecreation") == "Never"
            ):
                return False
            continue
        if not (
            len(routes) == 1
            and routes[0].get("Type") == "Resource"
            and routes[0].get("ResourceChange", {}).get("Action") == "Add"
            and routes[0].get("ResourceChange", {}).get("ResourceType") == "AWS::ApiGatewayV2::Route"
            and routes[0].get("ResourceChange", {}).get("Replacement") in ("False", False, None)
        ):
            return False
    return True


def has_exact_retired_amplify_cors_pruning(current: dict, desired: dict) -> bool:
    """Allow only removal of the two retired Amplify origins from live API CORS."""
    current = dict(current)
    desired = dict(desired)
    # API Gateway returns its false default while CloudFormation omits it.
    current.setdefault("AllowCredentials", False)
    desired.setdefault("AllowCredentials", False)
    current_origins = current.get("AllowOrigins")
    desired_origins = desired.get("AllowOrigins")
    if not isinstance(current_origins, list) or not isinstance(desired_origins, list):
        return False
    if len(current_origins) != len(set(current_origins)) or len(desired_origins) != len(set(desired_origins)):
        return False
    if not RETIRED_AMPLIFY_ORIGINS.issubset(current_origins):
        return False
    if set(desired_origins) != set(current_origins) - RETIRED_AMPLIFY_ORIGINS:
        return False
    return {
        key: value for key, value in current.items() if key != "AllowOrigins"
    } == {
        key: value for key, value in desired.items() if key != "AllowOrigins"
    }


def has_expected_lambda_integration(template: dict) -> bool:
    integration = template.get("Resources", {}).get("WalletIntegration", {})
    properties = integration.get("Properties", {})
    return (
        integration.get("Type") == "AWS::ApiGatewayV2::Integration"
        and properties.get("IntegrationType") == "AWS_PROXY"
        and properties.get("IntegrationUri") == {"Fn::GetAtt": ["WalletFunction", "Arn"]}
    )


def has_expected_evm_rpc_route(template: dict) -> bool:
    resources = template.get("Resources", {})
    route = resources.get("PostEvmTradeRpcRoute", {})
    reference = resources.get("PostJupiterTradeRpcRoute", {})
    properties = reference.get("Properties", {})
    return (
        route.get("Type") == "AWS::ApiGatewayV2::Route"
        and route.get("Condition") == "HasJupiterTradeRpc"
        and route.get("Properties") == {
            **properties,
            "RouteKey": "POST /v1/trade/evm-rpc",
        }
        and properties.get("AuthorizationType") == "JWT"
    )


def has_expected_market_top_prices_route(template: dict) -> bool:
    resources = template.get("Resources", {})
    route = resources.get("PostMarketTopPricesRoute", {})
    properties = route.get("Properties", {})
    return (
        route.get("Type") == "AWS::ApiGatewayV2::Route"
        and properties == {
            "ApiId": {"Ref": "WalletHttpApi"},
            "RouteKey": "POST /v1/market/top-prices",
            "Target": {
                "Fn::Join": ["", ["integrations/", {"Ref": "WalletIntegration"}]],
            },
            "AuthorizationType": "JWT",
            "AuthorizerId": {"Ref": "WalletJwtAuthorizerId"},
            "AuthorizationScopes": [],
        }
    )


def has_expected_public_jupiter_trade(template: dict) -> bool:
    """Validate public Jupiter routes and their narrowly-scoped rate limiter."""
    resources = template.get("Resources", {})
    conditions = template.get("Conditions", {})
    expected_condition = {
        "Fn::Or": [
            {"Condition": "HasJupiterTradeRpc"},
            {"Condition": "HasJupiterApi"},
        ]
    }
    table = resources.get("JupiterPublicRateLimitTable", {})
    expected_table = {
        "Condition": "HasPublicJupiterTrade",
        "Type": "AWS::DynamoDB::Table",
        "Properties": {
            "TableName": "pdao-wallet-beta-public-trade-limits",
            "BillingMode": "PAY_PER_REQUEST",
            "AttributeDefinitions": [{"AttributeName": "pk", "AttributeType": "S"}],
            "KeySchema": [{"AttributeName": "pk", "KeyType": "HASH"}],
            "TimeToLiveSpecification": {"AttributeName": "expiresAt", "Enabled": True},
            "SSESpecification": {"SSEEnabled": True},
            "Tags": [
                {"Key": "Project", "Value": "PDAO-Wallet"},
                {"Key": "Environment", "Value": "beta"},
            ],
        },
    }
    expected_policy = {
        "Fn::If": [
            "HasPublicJupiterTrade",
            {
                "PolicyName": "PDAOJupiterPublicTradeRateLimit",
                "PolicyDocument": {
                    "Version": "2012-10-17",
                    "Statement": [{
                        "Effect": "Allow",
                        "Action": "dynamodb:UpdateItem",
                        "Resource": {"Fn::GetAtt": ["JupiterPublicRateLimitTable", "Arn"]},
                    }],
                },
            },
            {"Ref": "AWS::NoValue"},
        ]
    }
    role = resources.get("WalletApiRole", {})
    policies = role.get("Properties", {}).get("Policies", [])
    function = resources.get("WalletFunction", {})
    function_properties = function.get("Properties", {})
    variables = function_properties.get("Environment", {}).get("Variables", {})
    expected_routes = {
        "PostJupiterTradeRpcPublicRoute": (
            "HasJupiterTradeRpc", "POST /v1/trade/solana-rpc/public",
        ),
        "PostJupiterApiPublicRoute": (
            "HasJupiterApi", "POST /v1/trade/jupiter/public",
        ),
    }
    if not (
        conditions.get("HasPublicJupiterTrade") == expected_condition
        and table == expected_table
        and role.get("Type") == "AWS::IAM::Role"
        and isinstance(policies, list)
        and policies.count(expected_policy) == 1
        and function.get("Type") == "AWS::Lambda::Function"
        and function_properties.get("Role") == {"Fn::GetAtt": ["WalletApiRole", "Arn"]}
        and variables.get("JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME") == {
            "Fn::If": [
                "HasPublicJupiterTrade",
                {"Ref": "JupiterPublicRateLimitTable"},
                {"Ref": "AWS::NoValue"},
            ]
        }
    ):
        return False
    expected_target = {"Fn::Join": ["", ["integrations/", {"Ref": "WalletIntegration"}]]}
    for logical_id, (condition, route_key) in expected_routes.items():
        if resources.get(logical_id) != {
            "Condition": condition,
            "Type": "AWS::ApiGatewayV2::Route",
            "Properties": {
                "ApiId": {"Ref": "WalletHttpApi"},
                "RouteKey": route_key,
                "Target": expected_target,
                "AuthorizationType": "NONE",
            },
        }:
            return False
    return True


def has_expected_supply_routes(template: dict) -> bool:
    """Require the two public CoinGecko endpoints to share the Wallet integration."""
    resources = template.get("Resources", {})
    target = {"Fn::Join": ["", ["integrations/", {"Ref": "WalletIntegration"}]]}
    expected = {
        "GetPdaoTotalSupplyRoute": "GET /api/supply/total.txt",
        "GetPdaoCirculatingSupplyRoute": "GET /api/supply/circulating.txt",
    }
    return all(resources.get(logical_id) == {
        "Type": "AWS::ApiGatewayV2::Route",
        "Properties": {
            "ApiId": {"Ref": "WalletHttpApi"},
            "RouteKey": route_key,
            "Target": target,
            "AuthorizationType": "NONE",
        },
    } for logical_id, route_key in expected.items())


def has_only_public_jupiter_trade_template_delta(current: dict, desired: dict) -> bool:
    """Require the deployed template to differ only by the validated Jupiter feature."""
    if not has_expected_public_jupiter_trade(desired):
        return False
    stripped = copy.deepcopy(desired)
    for key in ("JupiterPublicRateLimitTable", "PostJupiterTradeRpcPublicRoute", "PostJupiterApiPublicRoute"):
        if key not in stripped.get("Resources", {}):
            return False
        stripped["Resources"].pop(key)
    if "HasPublicJupiterTrade" not in stripped.get("Conditions", {}):
        return False
    stripped["Conditions"].pop("HasPublicJupiterTrade")
    policies = stripped.get("Resources", {}).get("WalletApiRole", {}).get("Properties", {}).get("Policies", [])
    expected_policy = {
        "Fn::If": [
            "HasPublicJupiterTrade",
            {
                "PolicyName": "PDAOJupiterPublicTradeRateLimit",
                "PolicyDocument": {
                    "Version": "2012-10-17",
                    "Statement": [{
                        "Effect": "Allow",
                        "Action": "dynamodb:UpdateItem",
                        "Resource": {"Fn::GetAtt": ["JupiterPublicRateLimitTable", "Arn"]},
                    }],
                },
            },
            {"Ref": "AWS::NoValue"},
        ]
    }
    if policies.count(expected_policy) != 1:
        return False
    policies.remove(expected_policy)
    function = stripped.get("Resources", {}).get("WalletFunction", {}).get("Properties", {})
    variables = function.get("Environment", {}).get("Variables", {})
    expected_table_ref = {
        "Fn::If": [
            "HasPublicJupiterTrade",
            {"Ref": "JupiterPublicRateLimitTable"},
            {"Ref": "AWS::NoValue"},
        ]
    }
    if variables.get("JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME") != expected_table_ref:
        return False
    variables.pop("JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME")
    baseline = copy.deepcopy(current)
    # CloudFormation does not treat the top-level Description as a resource
    # change; the deployed stack predates the current description wording.
    stripped.pop("Description", None)
    baseline.pop("Description", None)
    return stripped == baseline


def has_only_supply_route_template_delta(current: dict, desired: dict) -> bool:
    """Allow the exact public supply routes on top of either reviewed baseline."""
    if not has_expected_supply_routes(desired):
        return False
    stripped = copy.deepcopy(desired)
    for key in ("GetPdaoTotalSupplyRoute", "GetPdaoCirculatingSupplyRoute"):
        if key not in stripped.get("Resources", {}):
            return False
        stripped["Resources"].pop(key)
    return (
        has_exact_deployed_template_match(current, stripped)
        or has_only_public_jupiter_trade_template_delta(current, stripped)
    )


def has_exact_deployed_template_match(current: dict, desired: dict) -> bool:
    """Accept an already-deployed reviewed template, ignoring descriptive wording only."""
    current_copy = copy.deepcopy(current)
    desired_copy = copy.deepcopy(desired)
    current_copy.pop("Description", None)
    desired_copy.pop("Description", None)
    return current_copy == desired_copy


def summarize_changes(changes: list[dict]) -> list[dict]:
    """Return reviewable CloudFormation change metadata without property values."""
    summary = []
    for change in changes:
        resource = change.get("ResourceChange", {})
        details = []
        for detail in resource.get("Details", []):
            target = detail.get("Target", {})
            details.append({
                "attribute": target.get("Attribute"),
                "name": target.get("Name"),
                "requiresRecreation": target.get("RequiresRecreation"),
            })
        summary.append({
            "type": change.get("Type"),
            "action": resource.get("Action"),
            "logicalResourceId": resource.get("LogicalResourceId"),
            "resourceType": resource.get("ResourceType"),
            "replacement": resource.get("Replacement"),
            "scope": resource.get("Scope", []),
            "details": details,
        })
    return summary


def main(archive_path: Path, template_path: Path) -> None:
    import boto3
    from botocore.exceptions import WaiterError

    archive = archive_path.read_bytes()
    if not archive or len(archive) > 50 * 1024 * 1024:
        raise SystemExit("Wallet Lambda archive is empty or exceeds 50 MiB.")
    sha256, expected_code_hash, s3_key = artifact_identity(archive)
    template = template_path.read_text(encoding="utf-8")
    if len(template.encode("utf-8")) > 51_200:
        raise SystemExit("Rendered CloudFormation template exceeds the TemplateBody limit.")
    decoded_template = json.loads(template)
    function = decoded_template.get("Resources", {}).get("WalletFunction", {})
    code = function.get("Properties", {}).get("Code", {})
    if (
        function.get("Type") != "AWS::Lambda::Function"
        or code.get("S3Bucket") != BUCKET
        or code.get("S3Key", {}).get("Ref") != "WalletFunctionCodeS3Key"
        or decoded_template.get("Parameters", {}).get("WalletFunctionCodeS3Key", {}).get("AllowedPattern")
        != r"^codex-[a-z0-9-]+/wallet-api-bundle-[0-9a-f]{64}\.zip$"
    ):
        raise SystemExit("Wallet backend template does not match the reviewed artifact contract.")
    if not has_expected_lambda_integration(decoded_template):
        raise SystemExit("Wallet API integration must continue to invoke the reviewed WalletFunction.")
    if not has_expected_evm_rpc_route(decoded_template):
        raise SystemExit("Alchemy EVM Trade RPC must use the existing JWT authorizer and Wallet Lambda integration.")
    if not has_expected_market_top_prices_route(decoded_template):
        raise SystemExit("Alchemy top prices must use the existing JWT authorizer and Wallet Lambda integration.")
    if not has_expected_public_jupiter_trade(decoded_template):
        raise SystemExit("Public Jupiter routes must use the reviewed IP rate-limit table and narrowly scoped IAM policy.")
    if not has_expected_supply_routes(decoded_template):
        raise SystemExit("CoinGecko supply routes must be public GET routes on the reviewed Wallet Lambda integration.")

    cloudformation = boto3.client("cloudformation", region_name=REGION)
    s3 = boto3.client("s3", region_name=REGION)
    lamb = boto3.client("lambda", region_name=REGION)
    apigateway = boto3.client("apigatewayv2", region_name=REGION)
    stack_response = cloudformation.describe_stacks(StackName=STACK_NAME)
    stack = stack_response["Stacks"][0]
    expected_stack_arn = f"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{STACK_NAME}/"
    if not stack["StackId"].startswith(expected_stack_arn):
        raise SystemExit("The existing Wallet backend stack ARN did not match the pinned account and region.")
    if stack["StackStatus"] not in STABLE_STACK_STATUSES:
        raise SystemExit(f"Wallet backend stack is not stable: {stack['StackStatus']}.")
    deployed_template_response = cloudformation.get_template(
        StackName=STACK_NAME,
        TemplateStage="Original",
    )
    deployed_template = deployed_template_response.get("TemplateBody")
    if isinstance(deployed_template, str):
        deployed_template = json.loads(deployed_template)
    if not isinstance(deployed_template, dict) or not (
        has_exact_deployed_template_match(deployed_template, decoded_template)
        or has_only_public_jupiter_trade_template_delta(deployed_template, decoded_template)
        or has_only_supply_route_template_delta(deployed_template, decoded_template)
    ):
        raise SystemExit(
            "Refusing the release: the desired backend template must differ from the deployed template only by the reviewed public Jupiter resources and exact public supply routes."
        )
    current_parameters = {
        row["ParameterKey"]: row["ParameterValue"]
        for row in stack.get("Parameters", [])
        if "ParameterValue" in row
    }
    if "WalletFunctionCodeS3Key" not in current_parameters:
        raise SystemExit("The Wallet backend stack has no tracked Lambda artifact parameter.")

    live = lamb.get_function_configuration(FunctionName=FUNCTION_NAME)
    if live.get("Runtime") != "nodejs24.x":
        raise SystemExit(f"Refusing to deploy to unexpected Lambda runtime {live.get('Runtime')!r}.")
    if current_parameters["WalletFunctionCodeS3Key"] == s3_key:
        if live.get("CodeSha256") != expected_code_hash:
            raise SystemExit("Wallet Lambda code drift detected; refusing an implicit deployment.")
        print(json.dumps({
            "status": "already_current",
            "stack": STACK_NAME,
            "function": FUNCTION_NAME,
            "runtime": live["Runtime"],
            "sha256": sha256,
            "s3Key": s3_key,
        }))
        return

    live_api = apigateway.get_api(ApiId=API_ID)
    desired_cors = decoded_template.get("Resources", {}).get("WalletHttpApi", {}).get(
        "Properties", {}
    ).get("CorsConfiguration", {})
    allow_cors_pruning = has_exact_retired_amplify_cors_pruning(
        live_api.get("CorsConfiguration", {}), desired_cors
    )

    s3.put_object(
        Bucket=BUCKET,
        Key=s3_key,
        Body=archive,
        ContentType="application/zip",
        ServerSideEncryption="AES256",
    )
    parameters = [
        {"ParameterKey": key, "UsePreviousValue": True}
        for key in sorted(current_parameters)
        if key != "WalletFunctionCodeS3Key"
    ]
    parameters.append({"ParameterKey": "WalletFunctionCodeS3Key", "ParameterValue": s3_key})
    change_set_name = CHANGE_SET_PREFIX + sha256[:24]
    created = cloudformation.create_change_set(
        StackName=STACK_NAME,
        ChangeSetName=change_set_name,
        ChangeSetType="UPDATE",
        TemplateBody=template,
        Parameters=parameters,
        Capabilities=["CAPABILITY_IAM", "CAPABILITY_NAMED_IAM"],
        Description=f"CI-verified PDAO Wallet Lambda release {sha256}",
    )
    change_set_id = created["Id"]
    try:
        cloudformation.get_waiter("change_set_create_complete").wait(
            StackName=STACK_NAME,
            ChangeSetName=change_set_id,
            WaiterConfig={"Delay": 5, "MaxAttempts": 60},
        )
    except WaiterError:
        detail = cloudformation.describe_change_set(
            StackName=STACK_NAME, ChangeSetName=change_set_id
        )
        if detail.get("StatusReason", "").startswith("The submitted information didn't contain changes"):
            cloudformation.delete_change_set(StackName=STACK_NAME, ChangeSetName=change_set_id)
            raise SystemExit("CloudFormation reported no stack changes; deployment stopped for drift review.")
        raise

    detail = cloudformation.describe_change_set(StackName=STACK_NAME, ChangeSetName=change_set_id)
    changes = detail.get("Changes", [])
    if not allowed_change_set(
        changes,
        allow_evm_rpc_route=True,
        allow_market_top_prices_route=True,
        allow_public_jupiter_trade=True,
        allow_supply_routes=True,
        allow_retired_amplify_cors_pruning=allow_cors_pruning,
    ):
        cloudformation.delete_change_set(StackName=STACK_NAME, ChangeSetName=change_set_id)
        raise SystemExit(
            "Refusing the change set: only WalletFunction code, its direct API Gateway integration, reviewed route additions, retired-origin CORS pruning, the exact Jupiter public rate-limit resources, and the exact public supply routes may change without replacement. "
            "Safe change summary: "
            + json.dumps(summarize_changes(changes), sort_keys=True)
        )

    cloudformation.execute_change_set(StackName=STACK_NAME, ChangeSetName=change_set_id)
    try:
        cloudformation.get_waiter("stack_update_complete").wait(
            StackName=STACK_NAME,
            WaiterConfig={"Delay": 10, "MaxAttempts": 180},
        )
    except WaiterError as error:
        status = cloudformation.describe_stacks(StackName=STACK_NAME)["Stacks"][0]["StackStatus"]
        raise SystemExit(f"Wallet Lambda stack update failed and CloudFormation reported {status}.") from error

    final_stack = cloudformation.describe_stacks(StackName=STACK_NAME)["Stacks"][0]
    final_key = next(
        (row["ParameterValue"] for row in final_stack["Parameters"]
         if row["ParameterKey"] == "WalletFunctionCodeS3Key"),
        None,
    )
    final_function = lamb.get_function_configuration(FunctionName=FUNCTION_NAME)
    if final_key != s3_key or final_function.get("Runtime") != "nodejs24.x" or \
            final_function.get("CodeSha256") != expected_code_hash:
        raise SystemExit("Post-deploy Lambda or CloudFormation artifact verification failed.")

    print(json.dumps({
        "status": final_stack["StackStatus"],
        "stack": STACK_NAME,
        "function": FUNCTION_NAME,
        "runtime": final_function["Runtime"],
        "sha256": sha256,
        "s3Key": s3_key,
        "changeSet": change_set_id,
    }))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: deploy-wallet-lambda.py <wallet-api.zip> <rendered-template.json>")
    main(Path(sys.argv[1]), Path(sys.argv[2]))
