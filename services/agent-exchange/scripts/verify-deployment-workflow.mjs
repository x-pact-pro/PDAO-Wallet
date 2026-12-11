import { readFile } from "node:fs/promises";

const [workflow, verificationWorkflow, nodePin, packageText, deploymentPolicyText, deploymentTrustText] = await Promise.all([
  readFile(new URL("../../../.github/workflows/agent-exchange-production.yml", import.meta.url), "utf8"),
  readFile(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8"),
  readFile(new URL("../.nvmrc", import.meta.url), "utf8"),
  readFile(new URL("../package.json", import.meta.url), "utf8"),
  readFile(new URL("../infra/iam/agent-exchange-github-oidc-policy.json", import.meta.url), "utf8"),
  readFile(new URL("../infra/aws/agent-exchange-github-oidc-trust.json", import.meta.url), "utf8"),
]);

const packageJson = JSON.parse(packageText);
const deploymentPolicy = JSON.parse(deploymentPolicyText);
const deploymentTrust = JSON.parse(deploymentTrustText);
const deploymentJob = workflow.slice(workflow.indexOf("name: Deploy production Lambda"));
const checkoutStep = deploymentJob.indexOf("name: Checkout gated revision");
const pathSetupStep = deploymentJob.indexOf("name: Set deployment paths");
if (checkoutStep < 0 || pathSetupStep < 0 || checkoutStep > pathSetupStep) {
  throw new Error("the production checkout must run before service-scoped setup steps");
}
const requiredFragments = [
  'echo "should_deploy=true" >> "$GITHUB_OUTPUT"',
  "Agent Exchange source changed: deploying the exact verified monorepo revision.",
  "working-directory: services/agent-exchange",
  "node-version-file: services/agent-exchange/.nvmrc",
  '[[ "$NODE_VERSION" == "24.23.0" ]]',
  'test "$AWS_REGION" = "us-east-1"',
  'test "$FUNCTION_NAME" = "PrivateDAOAgentExchange-Virginia-Standby"',
  'test "$API_NAME" = "PrivateDAO-AgentExchange-Virginia-Standby"',
  "nodejs24.x) ;;",
  '--runtime "$LAMBDA_RUNTIME"',
  'echo "PREVIOUS_RUNTIME=$PREVIOUS_RUNTIME" >> "$GITHUB_ENV"',
  'echo "- Restored Lambda runtime: $RESTORED_RUNTIME"',
  '.payment_link_buyer_checkout.funded_execution == "enabled"',
  "PREVIOUS_ENVIRONMENT_PATH=$RUNNER_TEMP/privatedao-agent-exchange.environment.previous.json",
  "PREVIOUS_INTEGRATIONS_PATH=$RUNNER_TEMP/privatedao-agent-exchange.integrations.previous.json",
  "PREVIOUS_CORS_PATH=$RUNNER_TEMP/privatedao-agent-exchange.cors.previous.json",
  '"idempotency-key"',
  "PREVIOUS_SCHEDULE_PATH=$RUNNER_TEMP/privatedao-agent-exchange.schedule.previous.json",
  "PREVIOUS_SCHEDULE_TARGETS_PATH=$RUNNER_TEMP/privatedao-agent-exchange.schedule-targets.previous.json",
  "PREVIOUS_LAMBDA_POLICY_SIDS_PATH=$RUNNER_TEMP/privatedao-agent-exchange.lambda-policy-sids.previous.json",
  '--environment "file://$PREVIOUS_ENVIRONMENT_PATH"',
  "--cors-configuration \"file://$PREVIOUS_CORS_PATH\"",
  'FUNCTION_ARN="${BASE_FUNCTION_ARN}:${DEPLOYED_VERSION}"',
  '--qualifier "$DEPLOYED_VERSION"',
  'API Gateway $API_ID routed to immutable Lambda version $DEPLOYED_VERSION',
  "API Gateway routing and CORS restored to their captured pre-deploy settings.",
  "EventBridge settlement rule and targets restored to their captured pre-deploy state.",
  "aws events remove-targets",
  "aws events delete-rule",
  "aws lambda remove-permission",
];

for (const fragment of requiredFragments) {
  if (!workflow.includes(fragment)) throw new Error(`deployment workflow is missing: ${fragment}`);
}
if (workflow.includes("nodejs26.x")) {
  throw new Error("production deployment must reject Lambda runtimes outside nodejs24.x");
}

if (nodePin.trim() !== "24.23.0" || packageJson.engines?.node !== "24.23.0") {
  throw new Error("the Agent Exchange toolchain and package engine must both pin Node.js 24.23.0");
}
if (!verificationWorkflow.includes("agent-exchange-verify:")
  || !verificationWorkflow.includes("services/agent-exchange/package-lock.json")
  || !verificationWorkflow.includes('test "$(node --version)" = "v24.23.0"')) {
  throw new Error("CI is not enforcing the shared Node.js 24.23.0 pin");
}
if (!workflow.includes('echo "should_deploy=false"')
  || !workflow.includes('git diff --quiet "${DEPLOY_SHA}^" "$DEPLOY_SHA" -- services/agent-exchange')) {
  throw new Error("wallet-only monorepo commits must not redeploy the Agent Exchange Lambda");
}
if (workflow.includes("authorization-type NONE") || workflow.includes("route_auth")) {
  throw new Error("deployment workflow must not weaken API Gateway route authorization");
}
if (workflow.includes("API Gateway $API_ID routed to unqualified Lambda")) {
  throw new Error("deployment workflow still claims an unqualified production route");
}
if (deploymentPolicy.RoleName !== "PrivateDAOAgentExchange-GitHubOIDCDeploy"
  || deploymentPolicy.PolicyName !== "AgentExchangeLambdaDeploy") {
  throw new Error("the reviewed Virginia deployment policy identity changed");
}
const policyText = JSON.stringify(deploymentPolicy.PolicyDocument);
const trustText = JSON.stringify(deploymentTrust);
if (deploymentTrust.Statement?.length !== 1
  || !trustText.includes("repo:x-pact-pro@264253633/PDAO-Wallet@1460681150:environment:agent-exchange-production")
  || trustText.includes("PrivateDAO-Agent-Exchange")) {
  throw new Error("the deploy role trust must have only the Wallet monorepo production subject");
}
if (policyText.includes("eu-north-1") || policyText.includes("PrivateDAOAgentExchange-Function-N2zgpQmMN41S")) {
  throw new Error("the production OIDC role policy still authorizes retired Stockholm resources");
}
for (const action of [
  "events:DescribeRule",
  "events:ListTargetsByRule",
  "events:RemoveTargets",
  "events:DeleteRule",
  "lambda:RemovePermission",
]) {
  if (!policyText.includes(action)) throw new Error(`the Virginia deploy policy cannot roll back: missing ${action}`);
}
const environmentUpdate = workflow.indexOf('--environment "$environment"');
const publishVersion = workflow.indexOf("aws lambda publish-version");
if (environmentUpdate < 0 || publishVersion < 0 || environmentUpdate > publishVersion) {
  throw new Error("payout/runtime configuration must be reconciled before publishing the immutable Lambda version");
}
const environmentUpdateBlock = workflow.slice(environmentUpdate, publishVersion);
if (!environmentUpdateBlock.includes('--revision-id "$DEPLOYED_REVISION"')
  || environmentUpdateBlock.includes('--revision-id "$CODE_REVISION"')) {
  throw new Error("the payout environment update must use the refreshed Lambda revision after the runtime update");
}

console.log(`Deployment workflow verification: PASS (${requiredFragments.length} release and rollback guards; Node.js 24.23.0; Virginia only)`);
