#!/usr/bin/env python3
import importlib.util
import sys
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("deploy-wallet-lambda.py")
SPEC = importlib.util.spec_from_file_location("deploy_wallet_lambda", MODULE_PATH)
DEPLOY = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = DEPLOY
SPEC.loader.exec_module(DEPLOY)


class WalletLambdaReleaseGuardTests(unittest.TestCase):
    def test_release_role_api_gateway_permissions_are_scoped_to_wallet_routes(self):
        role_template = (MODULE_PATH.parent.parent / "infra/aws/wallet-amplify-release-role.yml").read_text()
        for expected in (
            "Sid: UpdateWalletDomainAppHeaders",
            "Action:\n                  - amplify:UpdateApp\n                Resource: arn:aws:amplify:us-east-1:535182441609:apps/d2iwf2bo6lci0r",
            "Sid: CreateWalletHttpApiRoutesForReviewedReleases",
            "Action:\n                  - apigateway:POST\n                Resource: arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk/routes",
            "Sid: ReadWalletHttpApiRoutesForCloudFormation",
            "arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk/routes/*",
            "Sid: RollBackWalletHttpApiRouteCreates",
            "Action:\n                  - apigateway:DELETE\n                Resource: arn:aws:apigateway:us-east-1::/apis/rhp4rjefsk/routes/*",
        ):
            self.assertIn(expected, role_template)
        self.assertNotIn("apigateway:*", role_template)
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
