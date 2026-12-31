import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("PrivatePAY provider code has no direct DynamoDB persistence dependency", async () => {
  const source = await readFile(new URL("../src/privatepay.mjs", import.meta.url), "utf8");
  for (const forbidden of [
    "@aws-sdk/client-dynamodb",
    "DynamoDBClient",
    "GetItemCommand",
    "PutItemCommand",
  ]) assert.doesNotMatch(source, new RegExp(forbidden));
});
