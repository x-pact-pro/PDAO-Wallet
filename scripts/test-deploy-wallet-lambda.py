#!/usr/bin/env python3
import importlib.util
import copy
import json
import sys
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("deploy-wallet-lambda.py")
SPEC = importlib.util.spec_from_file_location("deploy_wallet_lambda", MODULE_PATH)
DEPLOY = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = DEPLOY
SPEC.loader.exec_module(DEPLOY)


class WalletLambdaReleaseGuardTests(unittest.TestCase):
    def test_cors_pruning_allows_only_the_two_retired_amplify_origins(self):
        current = {
            "AllowCredentials": False,
            "AllowHeaders": ["content-type", "authorization"],
            "AllowMethods": ["GET", "POST", "OPTIONS"],
            "AllowOrigins": [
                "https://wallet.privatedao.org",
                "https://main.d1yr54h1b2l04l.amplifyapp.com",
                "https://main.d2iwf2bo6lci0r.amplifyapp.com",
                "https://localhost",
                "https://pdaowallet.com",
                "https://www.pdaowallet.com",
            ],
            "MaxAge": 300,
        }
        desired = {key: value for key, value in current.items() if key != "AllowCredentials"}
        desired["AllowOrigins"] = [
            "https://wallet.privatedao.org",
            "https://localhost",
            "https://pdaowallet.com",
            "https://www.pdaowallet.com",
        ]
        self.assertTrue(DEPLOY.has_exact_retired_amplify_cors_pruning(current, desired))

        added_origin = {**desired, "AllowOrigins": desired["AllowOrigins"] + ["https://other.example"]}
        self.assertFalse(DEPLOY.has_exact_retired_amplify_cors_pruning(current, added_origin))
        changed_methods = {**desired, "AllowMethods": ["GET", "POST"]}
        self.assertFalse(DEPLOY.has_exact_retired_amplify_cors_pruning(current, changed_methods))
        missing_retired_origin = {**current, "AllowOrigins": current["AllowOrigins"][:-1]}
        self.assertFalse(DEPLOY.has_exact_retired_amplify_cors_pruning(missing_retired_origin, desired))

    def test_change_set_allows_only_non_replacing_wallet_api_cors_change_when_opted_in(self):
        lambda_code_change = {"Type": "Resource", "ResourceChange": {
            "Action": "Modify", "LogicalResourceId": "WalletFunction",
            "ResourceType": "AWS::Lambda::Function", "Replacement": "False",
            "Scope": ["Properties"],
            "Details": [{"Target": {"Attribute": "Properties", "Name": "Code", "RequiresRecreation": "Never"}}],
        }}
        integration_uri_change = {"Type": "Resource", "ResourceChange": {
            "Action": "Modify", "LogicalResourceId": "WalletIntegration",
            "ResourceType": "AWS::ApiGatewayV2::Integration", "Replacement": "False",
            "Scope": ["Properties"],
            "Details": [{"Target": {"Attribute": "Properties", "Name": "IntegrationUri", "RequiresRecreation": "Never"}}],
        }}
        cors_change = {"Type": "Resource", "ResourceChange": {
            "Action": "Modify", "LogicalResourceId": "WalletHttpApi",
            "ResourceType": "AWS::ApiGatewayV2::Api", "Replacement": "False",
            "Scope": ["Properties"],
            "Details": [{"Target": {"Attribute": "Properties", "Name": "CorsConfiguration", "RequiresRecreation": "Never"}}],
        }}
        changes = [lambda_code_change, integration_uri_change, cors_change]
        self.assertFalse(DEPLOY.allowed_change_set(changes))
        self.assertTrue(DEPLOY.allowed_change_set(changes, allow_retired_amplify_cors_pruning=True))
        replacement = {**cors_change, "ResourceChange": {**cors_change["ResourceChange"], "Replacement": "True"}}
        self.assertFalse(DEPLOY.allowed_change_set(
            [lambda_code_change, integration_uri_change, replacement],
            allow_retired_amplify_cors_pruning=True,
        ))
        unrelated_property = {**cors_change, "ResourceChange": {**cors_change["ResourceChange"], "Details": [
            {"Target": {"Attribute": "Properties", "Name": "Name", "RequiresRecreation": "Never"}}
        ]}}
        self.assertFalse(DEPLOY.allowed_change_set(
            [lambda_code_change, integration_uri_change, unrelated_property],
            allow_retired_amplify_cors_pruning=True,
        ))

    def test_release_role_api_gateway_permissions_are_scoped_to_wallet_routes(self):
        role_template = (MODULE_PATH.parent.parent / "infra/aws/wallet-amplify-release-role.yml").read_text()
        for expected in (
            "Sid: UpdateWalletDomainAppHeaders",
            "Action:\n                  - amplify:UpdateApp\n                Resource: arn:aws:amplify:us-east-1:535182441609:apps/d2iwf2bo6lci0r",
            "Sid: CreateWalletHttpApiRoutesForReviewedReleases",
            "Action:\n                  - apigateway:POST\n                Resource: arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk/routes",
            "Sid: UpdateWalletApiCorsForReviewedReleases",
            "Action:\n                  - apigateway:PATCH\n                Resource: arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk",
            "Sid: ReadWalletBackendTemplateForReviewedReleases",
            "Action:\n                  - cloudformation:GetTemplate\n                Resource: arn:aws:cloudformation:us-east-1:535182441609:stack/pdao-wallet-beta-backend/*",
            "Sid: ManageWalletLambdaInlinePolicyForReviewedReleases",
            "Action:\n                  - iam:PutRolePolicy\n                  - iam:DeleteRolePolicy\n                Resource: arn:aws:iam::535182441609:role/pdao-wallet-beta-lambda-role",
            "Sid: ReadWalletPublicTradeRateLimitTableForCloudFormation",
            "Action:\n                  - dynamodb:DescribeTable\n                Resource: arn:aws:dynamodb:us-east-1:535182441609:table/pdao-wallet-beta-public-trade-limits",
            "Sid: ReadWalletPrimaryTableArnForReviewedReleases",
            "Action:\n                  - dynamodb:DescribeTable\n                Resource: arn:aws:dynamodb:us-east-1:535182441609:table/pdao-wallet-beta",
            "Sid: CreateWalletPublicTradeRateLimitTableForReviewedReleases",
            "Action:\n                  - dynamodb:CreateTable\n                Resource: arn:aws:dynamodb:us-east-1:535182441609:table/pdao-wallet-beta-public-trade-limits",
            "Sid: ManageWalletPublicTradeRateLimitTableMetadataAndRollback",
            "Action:\n                  - dynamodb:DeleteTable\n                  - dynamodb:ListTagsOfResource\n                  - dynamodb:TagResource\n                  - dynamodb:UntagResource\n                  - dynamodb:DescribeTimeToLive\n                  - dynamodb:UpdateTimeToLive\n                Resource: arn:aws:dynamodb:us-east-1:535182441609:table/pdao-wallet-beta-public-trade-limits",
            "Sid: ReadWalletHttpApiRoutesForCloudFormation",
            "arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk/routes/*",
            "Sid: RollBackWalletHttpApiRouteCreates",
            "Action:\n                  - apigateway:DELETE\n                Resource: arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk/routes/*",
            "Sid: UpdateOnlyWalletApiFunction",
            "Action:\n                  - lambda:GetFunction\n                  - lambda:GetFunctionConfiguration\n                  - lambda:UpdateFunctionCode\n                  - lambda:UpdateFunctionConfiguration\n                Resource: arn:aws:lambda:us-east-1:535182441609:function:pdao-wallet-beta-api",
            "Sid: PassOnlyWalletExecutionRoleToLambda",
            "Action:\n                  - iam:PassRole\n                Resource: arn:aws:iam::535182441609:role/pdao-wallet-beta-lambda-role\n                Condition:\n                  StringEquals:\n                    iam:PassedToService: lambda.amazonaws.com",
        ):
            self.assertIn(expected, role_template)
        self.assertNotIn("apigateway:*", role_template)
        self.assertNotIn("apigateway:PATCH\n                Resource: arn:aws:apigateway:us-east-1::*", role_template)
        self.assertNotIn("arn:aws:apigateway:us-east-1::*", role_template)

    def test_completed_rollback_is_a_stable_recoverable_stack_state(self):
        self.assertIn("CREATE_COMPLETE", DEPLOY.STABLE_STACK_STATUSES)
        self.assertIn("UPDATE_COMPLETE", DEPLOY.STABLE_STACK_STATUSES)
        self.assertIn("UPDATE_ROLLBACK_COMPLETE", DEPLOY.STABLE_STACK_STATUSES)
        self.assertNotIn("UPDATE_ROLLBACK_IN_PROGRESS", DEPLOY.STABLE_STACK_STATUSES)
        self.assertNotIn("UPDATE_ROLLBACK_FAILED", DEPLOY.STABLE_STACK_STATUSES)

    def test_artifact_key_is_content_addressed_and_sha256_is_lambda_encoded(self):
        hex_digest, code_hash, s3_key = DEPLOY.artifact_identity(b"wallet-lambda-fixture")
        self.assertRegex(hex_digest, r"^[0-9a-f]{64}$")
        self.assertEqual(s3_key, f"{DEPLOY.PREFIX}/wallet-api-bundle-{hex_digest}.zip")
        self.assertEqual(DEPLOY.base64.b64decode(code_hash).hex(), hex_digest)

    def test_change_set_may_update_only_function_code_and_its_direct_integration(self):
        self.assertTrue(DEPLOY.allowed_change_set([{
            "Type": "Resource",
            "ResourceChange": {
                "Action": "Modify",
                "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function",
                "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{
                    "Target": {
                        "Attribute": "Properties",
                        "Name": "Code",
                        "RequiresRecreation": "Never",
                    },
                }],
            },
        }, {
            "Type": "Resource",
            "ResourceChange": {
                "Action": "Modify",
                "LogicalResourceId": "WalletIntegration",
                "ResourceType": "AWS::ApiGatewayV2::Integration",
                "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{
                    "Target": {
                        "Attribute": "Properties",
                        "Name": "IntegrationUri",
                        "RequiresRecreation": "Never",
                    },
                }],
            },
        }]))
        # CloudFormation can split one Lambda Code update into multiple
        # change records for the same logical resource. Permit only Code-only
        # records while retaining the integration and replacement constraints.
        lambda_code_change = {
            "Type": "Resource",
            "ResourceChange": {
                "Action": "Modify",
                "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function",
                "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{
                    "Target": {
                        "Attribute": "Properties",
                        "Name": "Code",
                        "RequiresRecreation": "Never",
                    },
                }],
            },
        }
        integration_uri_change = {
            "Type": "Resource",
            "ResourceChange": {
                "Action": "Modify",
                "LogicalResourceId": "WalletIntegration",
                "ResourceType": "AWS::ApiGatewayV2::Integration",
                "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{
                    "Target": {
                        "Attribute": "Properties",
                        "Name": "IntegrationUri",
                        "RequiresRecreation": "Never",
                    },
                }],
            },
        }
        self.assertTrue(DEPLOY.allowed_change_set([
            lambda_code_change, dict(lambda_code_change), integration_uri_change,
        ]))
        route_add = {"Type": "Resource", "ResourceChange": {
            "Action": "Add", "LogicalResourceId": "PostEvmTradeRpcRoute",
            "ResourceType": "AWS::ApiGatewayV2::Route", "Replacement": False,
        }}
        self.assertTrue(DEPLOY.allowed_change_set([
            lambda_code_change, integration_uri_change, route_add,
        ], allow_evm_rpc_route=True))
        self.assertTrue(DEPLOY.allowed_change_set([
            lambda_code_change, integration_uri_change,
        ], allow_evm_rpc_route=True))
        market_route_add = {"Type": "Resource", "ResourceChange": {
            "Action": "Add", "LogicalResourceId": "PostMarketTopPricesRoute",
            "ResourceType": "AWS::ApiGatewayV2::Route", "Replacement": False,
        }}
        self.assertTrue(DEPLOY.allowed_change_set([
            lambda_code_change, integration_uri_change, market_route_add,
        ], allow_market_top_prices_route=True))
        self.assertFalse(DEPLOY.allowed_change_set([
            lambda_code_change, integration_uri_change, market_route_add,
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([
            lambda_code_change, integration_uri_change,
            {**market_route_add, "ResourceChange": {**market_route_add["ResourceChange"], "Action": "Modify"}},
        ], allow_market_top_prices_route=True))
        self.assertFalse(DEPLOY.allowed_change_set([
            lambda_code_change, integration_uri_change,
            {**route_add, "ResourceChange": {**route_add["ResourceChange"], "Action": "Modify"}},
        ], allow_evm_rpc_route=True))
        self.assertFalse(DEPLOY.allowed_change_set([
            lambda_code_change,
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function", "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "Runtime", "RequiresRecreation": "Never"}}],
            }},
            integration_uri_change,
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function", "Replacement": "True",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "Code", "RequiresRecreation": "Never"}}],
            }},
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletIntegration",
                "ResourceType": "AWS::ApiGatewayV2::Integration", "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "IntegrationUri", "RequiresRecreation": "Never"}}],
            }},
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletTable",
                "ResourceType": "AWS::DynamoDB::Table", "Replacement": "False",
            }},
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletIntegration",
                "ResourceType": "AWS::ApiGatewayV2::Integration", "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "IntegrationUri", "RequiresRecreation": "Never"}}],
            }},
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function", "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "Code", "RequiresRecreation": "Never"}}],
            }},
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletIntegration",
                "ResourceType": "AWS::ApiGatewayV2::Integration", "Replacement": "True",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "IntegrationUri", "RequiresRecreation": "Never"}}],
            }},
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function", "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "Runtime", "RequiresRecreation": "Never"}}],
            }},
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletIntegration",
                "ResourceType": "AWS::ApiGatewayV2::Integration", "Replacement": "False",
                "Scope": ["Properties"],
                "Details": [{"Target": {"Attribute": "Properties", "Name": "IntegrationUri", "RequiresRecreation": "Never"}}],
            }},
        ]))

    def test_wallet_integration_must_still_target_the_wallet_function(self):
        template = {"Resources": {"WalletIntegration": {
            "Type": "AWS::ApiGatewayV2::Integration",
            "Properties": {
                "IntegrationType": "AWS_PROXY",
                "IntegrationUri": {"Fn::GetAtt": ["WalletFunction", "Arn"]},
            },
        }}}
        self.assertTrue(DEPLOY.has_expected_lambda_integration(template))
        template["Resources"]["WalletIntegration"]["Properties"]["IntegrationUri"] = "https://example.invalid"
        self.assertFalse(DEPLOY.has_expected_lambda_integration(template))

    def test_alchemy_evm_rpc_route_must_match_existing_jwt_trade_route(self):
        reference = {
            "Type": "AWS::ApiGatewayV2::Route",
            "Condition": "HasJupiterTradeRpc",
            "Properties": {
                "ApiId": {"Ref": "WalletHttpApi"},
                "RouteKey": "POST /v1/trade/solana-rpc",
                "Target": {"Fn::Join": ["", ["integrations/", {"Ref": "WalletIntegration"}]]},
                "AuthorizationType": "JWT",
                "AuthorizerId": {"Ref": "WalletJwtAuthorizerId"},
                "AuthorizationScopes": [],
            },
        }
        route = {
            "Type": "AWS::ApiGatewayV2::Route",
            "Condition": "HasJupiterTradeRpc",
            "Properties": {
                **reference["Properties"],
                "RouteKey": "POST /v1/trade/evm-rpc",
            },
        }
        template = {"Resources": {
            "PostJupiterTradeRpcRoute": reference,
            "PostEvmTradeRpcRoute": route,
        }}
        self.assertTrue(DEPLOY.has_expected_evm_rpc_route(template))
        route["Properties"]["AuthorizationType"] = "NONE"
        self.assertFalse(DEPLOY.has_expected_evm_rpc_route(template))

    def test_alchemy_top_prices_route_is_exact_and_jwt_protected(self):
        template = {"Resources": {"PostMarketTopPricesRoute": {
            "Type": "AWS::ApiGatewayV2::Route",
            "Properties": {
                "ApiId": {"Ref": "WalletHttpApi"},
                "RouteKey": "POST /v1/market/top-prices",
                "Target": {"Fn::Join": ["", ["integrations/", {"Ref": "WalletIntegration"}]]},
                "AuthorizationType": "JWT",
                "AuthorizerId": {"Ref": "WalletJwtAuthorizerId"},
                "AuthorizationScopes": [],
            },
        }}}
        self.assertTrue(DEPLOY.has_expected_market_top_prices_route(template))
        route = template["Resources"]["PostMarketTopPricesRoute"]["Properties"]
        route["AuthorizationType"] = "NONE"
        self.assertFalse(DEPLOY.has_expected_market_top_prices_route(template))

    def test_public_jupiter_routes_have_exact_rate_limit_and_iam_scope(self):
        template_path = MODULE_PATH.parent.parent / "infra/stacks/pdao-wallet-beta-backend.template.json"
        desired = json.loads(template_path.read_text())
        self.assertTrue(DEPLOY.has_expected_public_jupiter_trade(desired))

        bad_route = copy.deepcopy(desired)
        bad_route["Resources"]["PostJupiterApiPublicRoute"]["Properties"]["AuthorizationType"] = "JWT"
        self.assertFalse(DEPLOY.has_expected_public_jupiter_trade(bad_route))

        broad_policy = copy.deepcopy(desired)
        policy = broad_policy["Resources"]["WalletApiRole"]["Properties"]["Policies"]
        public_policy = next(row for row in policy if row.get("Fn::If", [None])[0] == "HasPublicJupiterTrade")
        public_policy["Fn::If"][1]["PolicyDocument"]["Statement"][0]["Action"] = "dynamodb:*"
        self.assertFalse(DEPLOY.has_expected_public_jupiter_trade(broad_policy))

        unencrypted_table = copy.deepcopy(desired)
        unencrypted_table["Resources"]["JupiterPublicRateLimitTable"]["Properties"]["SSESpecification"]["SSEEnabled"] = False
        self.assertFalse(DEPLOY.has_expected_public_jupiter_trade(unencrypted_table))

    def test_public_supply_routes_are_exact_and_unauthed(self):
        template_path = MODULE_PATH.parent.parent / "infra/stacks/pdao-wallet-beta-backend.template.json"
        desired = json.loads(template_path.read_text())
        self.assertTrue(DEPLOY.has_expected_supply_routes(desired))

        protected = copy.deepcopy(desired)
        protected["Resources"]["GetPdaoTotalSupplyRoute"]["Properties"]["AuthorizationType"] = "JWT"
        self.assertFalse(DEPLOY.has_expected_supply_routes(protected))

        wrong_path = copy.deepcopy(desired)
        wrong_path["Resources"]["GetPdaoCirculatingSupplyRoute"]["Properties"]["RouteKey"] = "GET /supply"
        self.assertFalse(DEPLOY.has_expected_supply_routes(wrong_path))

    def test_supply_routes_can_be_the_only_addition_to_reviewed_baselines(self):
        desired = json.loads((MODULE_PATH.parent.parent / "infra/stacks/pdao-wallet-beta-backend.template.json").read_text())
        current = copy.deepcopy(desired)
        current["Resources"].pop("GetPdaoTotalSupplyRoute")
        current["Resources"].pop("GetPdaoCirculatingSupplyRoute")
        self.assertTrue(DEPLOY.has_only_supply_route_template_delta(current, desired))

        unrelated = copy.deepcopy(current)
        unrelated["Resources"]["WalletFunction"]["Properties"]["Timeout"] = 90
        self.assertFalse(DEPLOY.has_only_supply_route_template_delta(unrelated, desired))

    def test_public_jupiter_template_must_be_the_only_deployed_template_delta(self):
        desired = json.loads((MODULE_PATH.parent.parent / "infra/stacks/pdao-wallet-beta-backend.template.json").read_text())
        self.assertTrue(DEPLOY.has_exact_deployed_template_match(desired, desired))
        description_drift = copy.deepcopy(desired)
        description_drift["Description"] = "Current descriptive wording"
        self.assertTrue(DEPLOY.has_exact_deployed_template_match(description_drift, desired))
        unrelated_drift = copy.deepcopy(desired)
        unrelated_drift["Resources"]["WalletFunction"]["Properties"]["Timeout"] = 90
        self.assertFalse(DEPLOY.has_exact_deployed_template_match(unrelated_drift, desired))

        current = copy.deepcopy(desired)
        current["Conditions"].pop("HasPublicJupiterTrade")
        for resource_id in (
            "JupiterPublicRateLimitTable",
            "PostJupiterTradeRpcPublicRoute",
            "PostJupiterApiPublicRoute",
        ):
            current["Resources"].pop(resource_id)
        policies = current["Resources"]["WalletApiRole"]["Properties"]["Policies"]
        policies[:] = [row for row in policies if row.get("Fn::If", [None])[0] != "HasPublicJupiterTrade"]
        variables = current["Resources"]["WalletFunction"]["Properties"]["Environment"]["Variables"]
        variables.pop("JUPITER_PUBLIC_RATE_LIMIT_TABLE_NAME")
        self.assertTrue(DEPLOY.has_only_public_jupiter_trade_template_delta(current, desired))

        drifted_current = copy.deepcopy(current)
        drifted_current["Resources"]["WalletApiRole"]["Properties"]["Policies"].append({"Effect": "Allow", "Action": "*"})
        self.assertFalse(DEPLOY.has_only_public_jupiter_trade_template_delta(drifted_current, desired))

        unrelated_desired = copy.deepcopy(desired)
        unrelated_desired["Resources"]["WalletFunction"]["Properties"]["Timeout"] = 90
        self.assertFalse(DEPLOY.has_only_public_jupiter_trade_template_delta(current, unrelated_desired))

    def test_change_set_accepts_only_public_jupiter_rate_limit_additions(self):
        lambda_change = {"Type": "Resource", "ResourceChange": {
            "Action": "Modify", "LogicalResourceId": "WalletFunction",
            "ResourceType": "AWS::Lambda::Function", "Replacement": "False",
            "Scope": ["Properties"],
            "Details": [
                {"Target": {"Attribute": "Properties", "Name": "Code", "RequiresRecreation": "Never"}},
                {"Target": {"Attribute": "Properties", "Name": "Environment", "RequiresRecreation": "Never"}},
                {"Target": {"Attribute": "Properties", "Name": "Role", "RequiresRecreation": "Never"}},
            ],
        }}
        integration_change = {"Type": "Resource", "ResourceChange": {
            "Action": "Modify", "LogicalResourceId": "WalletIntegration",
            "ResourceType": "AWS::ApiGatewayV2::Integration", "Replacement": "False",
            "Scope": ["Properties"],
            "Details": [{"Target": {"Attribute": "Properties", "Name": "IntegrationUri", "RequiresRecreation": "Never"}}],
        }}
        role_change = {"Type": "Resource", "ResourceChange": {
            "Action": "Modify", "LogicalResourceId": "WalletApiRole",
            "ResourceType": "AWS::IAM::Role", "Replacement": "False", "Scope": ["Properties"],
            "Details": [
                {"Target": {"Attribute": "Properties", "Name": "Policies", "RequiresRecreation": "Never"}},
                {"Target": {"Attribute": "Properties", "Name": "Policies", "RequiresRecreation": "Never"}},
            ],
        }}
        table_add = {"Type": "Resource", "ResourceChange": {
            "Action": "Add", "LogicalResourceId": "JupiterPublicRateLimitTable",
            "ResourceType": "AWS::DynamoDB::Table", "Replacement": None,
        }}
        rpc_route_add = {"Type": "Resource", "ResourceChange": {
            "Action": "Add", "LogicalResourceId": "PostJupiterTradeRpcPublicRoute",
            "ResourceType": "AWS::ApiGatewayV2::Route", "Replacement": None,
        }}
        api_route_add = {"Type": "Resource", "ResourceChange": {
            "Action": "Add", "LogicalResourceId": "PostJupiterApiPublicRoute",
            "ResourceType": "AWS::ApiGatewayV2::Route", "Replacement": None,
        }}
        changes = [lambda_change, integration_change, role_change, table_add, rpc_route_add, api_route_add]
        self.assertFalse(DEPLOY.allowed_change_set(changes))
        self.assertTrue(DEPLOY.allowed_change_set(changes, allow_public_jupiter_trade=True))

        broad_role_change = copy.deepcopy(role_change)
        broad_role_change["ResourceChange"]["Details"][0]["Target"]["Name"] = "AssumeRolePolicyDocument"
        self.assertFalse(DEPLOY.allowed_change_set(
            [lambda_change, integration_change, broad_role_change, table_add, rpc_route_add, api_route_add],
            allow_public_jupiter_trade=True,
        ))

        replacing_table = copy.deepcopy(table_add)
        replacing_table["ResourceChange"]["Replacement"] = "True"
        self.assertFalse(DEPLOY.allowed_change_set(
            [lambda_change, integration_change, role_change, replacing_table, rpc_route_add, api_route_add],
            allow_public_jupiter_trade=True,
        ))

        missing_limiter = [lambda_change, integration_change, role_change, rpc_route_add, api_route_add]
        self.assertFalse(DEPLOY.allowed_change_set(missing_limiter, allow_public_jupiter_trade=True))

    def test_change_summary_reports_only_property_names_not_values(self):
        changes = [{
            "Type": "Resource",
            "ResourceChange": {
                "Action": "Modify",
                "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function",
                "Replacement": "Conditional",
                "Scope": ["Properties"],
                "Details": [{
                    "Target": {
                        "Attribute": "Properties",
                        "Name": "Code.S3Key",
                        "RequiresRecreation": "Never",
                    },
                    "Evaluation": "Static",
                    "ChangeSource": "ParameterReference",
                    "CausingEntity": "WalletFunctionCodeS3Key",
                }],
            },
        }]
        summary = DEPLOY.summarize_changes(changes)
        self.assertEqual(summary[0]["replacement"], "Conditional")
        self.assertEqual(summary[0]["details"][0]["name"], "Code.S3Key")
        self.assertNotIn("Value", repr(summary))
        self.assertNotIn("zip", repr(summary))


if __name__ == "__main__":
    unittest.main()
