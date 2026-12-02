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
    def test_artifact_key_is_content_addressed_and_sha256_is_lambda_encoded(self):
        hex_digest, code_hash, s3_key = DEPLOY.artifact_identity(b"wallet-lambda-fixture")
        self.assertRegex(hex_digest, r"^[0-9a-f]{64}$")
        self.assertEqual(s3_key, f"{DEPLOY.PREFIX}/wallet-api-bundle-{hex_digest}.zip")
        self.assertEqual(DEPLOY.base64.b64decode(code_hash).hex(), hex_digest)

    def test_change_set_must_modify_only_wallet_lambda_without_replacement(self):
        self.assertTrue(DEPLOY.allowed_change_set([{
            "Type": "Resource",
            "ResourceChange": {
                "Action": "Modify",
                "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function",
                "Replacement": "False",
            },
        }]))
        self.assertFalse(DEPLOY.allowed_change_set([]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function", "Replacement": "True",
            }},
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletTable",
                "ResourceType": "AWS::DynamoDB::Table", "Replacement": "False",
            }},
        ]))
        self.assertFalse(DEPLOY.allowed_change_set([
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletFunction",
                "ResourceType": "AWS::Lambda::Function", "Replacement": "False",
            }},
            {"Type": "Resource", "ResourceChange": {
                "Action": "Modify", "LogicalResourceId": "WalletTable",
                "ResourceType": "AWS::DynamoDB::Table", "Replacement": "False",
            }},
        ]))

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
