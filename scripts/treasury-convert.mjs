#!/usr/bin/env node
import { constants } from "node:fs";
import { open, mkdir, link, unlink, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline/promises";
import { spawn } from "node:child_process";
import { Connection, PublicKey } from "@solana/web3.js";
import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import bs58 from "bs58";
import { decodeJupiterTransaction } from "../src/lib/jupiterOrder.ts";
import { createTreasuryExecutor } from "./lib/treasury-executor.mjs";

export async function readOwnerFile(path, limit = 16384) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > limit)
      throw Error("Use a regular owner-only file with mode 0600.");
    return await handle.readFile();
  } finally { await handle.close(); }
}
export async function signWithOwnerFile(path, wire, expectedOwner) {
  let raw, bytes, parsed;
  try {
    raw = await readOwnerFile(path);
    const text = raw.toString("utf8").trim();
    if (text.startsWith("[")) {
      parsed = JSON.parse(text);
      if (!Array.isArray(parsed) || !parsed.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) throw Error();
      bytes = Uint8Array.from(parsed);
    } else bytes = bs58.decode(text);
    if (![32, 64].includes(bytes.length)) throw Error();
    const seed = bytes.subarray(0, 32), publicKey = await getPublicKeyAsync(seed);
    if (new PublicKey(publicKey).toBase58() !== expectedOwner ||
      bytes.length === 64 && !publicKey.every((byte, index) => byte === bytes[index + 32])) throw Error();
    const transaction = decodeJupiterTransaction(wire);
    if (transaction.message.staticAccountKeys[0].toBase58() !== expectedOwner || transaction.signatures.length !== 1 ||
      transaction.signatures[0].some(byte => byte !== 0)) throw Error();
    transaction.signatures[0] = await signAsync(transaction.message.serialize(), seed);
    return Buffer.from(transaction.serialize()).toString("base64");
  } catch { throw Error("The local key file could not sign for the reviewed treasury."); }
  finally { raw?.fill(0); bytes?.fill(0); if (Array.isArray(parsed)) parsed.fill(0); }
}
export async function createOwnerJournal(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) throw Error("Use an owner-only state directory (0700).");
  const file = id => {
    if (!/^treasury_conversion_[a-f0-9]{64}$/.test(id)) throw Error("Invalid batch ID.");
    return join(directory, `${id}.json`);
  };
  return {
    load: async id => {
      try { return JSON.parse((await readOwnerFile(file(id), 32768)).toString("utf8")); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    },
    save: async (id, record) => {
      const target = file(id), temporary = `${target}.${randomUUID()}.tmp`;
      const handle = await open(temporary, "wx", 0o600);
      try {
        try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); }
        finally { await handle.close(); }
        try { await link(temporary, target); }
        catch (error) {
          if (error.code !== "EEXIST" || !isDeepStrictEqual(JSON.parse((await readOwnerFile(target, 32768)).toString("utf8")), record))
            throw Error("The durable original transaction cannot be replaced.");
        }
        const parent = await open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      } finally { await unlink(temporary); }
    },
  };
}
export async function acquireOwnerLock(directory) {
  // Linux/util-linux flock locks the shared open file description. The parent
  // keeps this directory descriptor after flock exits; the kernel releases the
  // lock when the parent closes it or dies. Never unlink/recreate a lock inode.
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
      throw Error("Use an owner-only state directory (0700).");
    await new Promise((resolve, reject) => {
      const child = spawn("flock", ["--nonblock", "--conflict-exit-code", "73", "3"],
        { stdio: ["ignore", "ignore", "ignore", handle.fd] });
      child.once("error", () => reject(Error("The owner command requires util-linux flock.")));
      child.once("exit", code => code === 0 ? resolve() : reject(Error(code === 73
        ? "Another treasury command owns this state directory."
        : "The state directory could not be locked.")));
    });
    return handle;
  } catch (error) { await handle.close(); throw error; }
}
export async function requestJson(url, options = {}) {
  let response;
  try { response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30000) }); }
  catch { throw Error("Service response unavailable. Resume the original batch if it was signed."); }
  let body;
  try { body = await response.json(); } catch { throw Error("Service returned an unreadable response."); }
  if (!response.ok) {
    const code = typeof body.code === "string" && /^TREASURY_[A-Z_]{1,80}$/.test(body.code) ? body.code : "SERVICE_UNAVAILABLE";
    throw Object.assign(Error(`Request failed (${response.status}, ${code}).`), { code });
  }
  return body;
}
async function main(argv) {
  if (argv.length === 0 || argv.includes("--help")) {
    console.log("Usage: node scripts/treasury-convert.mjs review|execute|resume --batch ID --config FILE [--slippage-bps 100] [--key-file FILE]");
    return;
  }
  const [action, ...args] = argv, flags = {};
  if (!["review", "execute", "resume"].includes(action) || args.length % 2) throw Error("Invalid command. Use --help.");
  for (let i = 0; i < args.length; i += 2) {
    if (!["--batch", "--config", "--slippage-bps", "--key-file"].includes(args[i]) || Object.hasOwn(flags, args[i])) throw Error("Invalid option.");
    flags[args[i]] = args[i + 1];
  }
  if (!flags["--batch"] || !flags["--config"] || action === "execute" && !flags["--key-file"]) throw Error("Required command options are missing.");
  const config = JSON.parse((await readOwnerFile(flags["--config"])).toString("utf8"));
  const secret = async field => (await readOwnerFile(config[field])).toString("utf8").trim();
  const [admin, jupiter, rpc] = await Promise.all([secret("adminTokenFile"), secret("jupiterApiKeyFile"), secret("rpcUrlFile")]);
  const rpcUrl = new URL(rpc);
  if (rpcUrl.protocol !== "https:" || rpcUrl.username || rpcUrl.password || !admin || !jupiter) throw Error("Invalid service configuration.");
  const directory = resolve(config.stateDirectory || join(homedir(), ".local/state/pdao-wallet/treasury-executions"));
  const journal = await createOwnerJournal(directory);
  // This is a local-process exclusion only, not a cross-device treasury spend lock.
  const lock = await acquireOwnerLock(directory);
  try {
    const connection = new Connection(rpc, { commitment: "confirmed", disableRetryOnRateLimit: true,
      fetch: (url, options) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30000) }) });
    if (await connection.getGenesisHash() !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw Error("The configured RPC is not Solana Mainnet.");
    const api = (id, operation, body) => {
      if (!/^treasury_conversion_[a-f0-9]{64}$/.test(id)) throw Error("Invalid batch ID.");
      return requestJson(`https://agents.pdaowallet.com/api/treasury/conversions/${id}${operation ? `/${operation}` : ""}`,
        { method: operation ? "POST" : "GET", headers: { "x-pdao-admin-smoke": admin, "content-type": "application/json" },
          ...(operation ? { body: JSON.stringify(body) } : {}) });
    };
    const executor = createTreasuryExecutor({ api, connection, ...journal,
      order: query => requestJson(`https://api.jup.ag/swap/v2/order?${new URLSearchParams(query)}`, { headers: { "x-api-key": jupiter } }),
      submit: body => requestJson("https://api.jup.ag/swap/v2/execute", { method: "POST", headers: { "x-api-key": jupiter,
        "content-type": "application/json" }, body: JSON.stringify(body) }),
      sign: (wire, owner) => signWithOwnerFile(flags["--key-file"], wire, owner),
      confirm: async receipt => {
        console.log(JSON.stringify(receipt, null, 2));
        if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("Owner confirmation requires an interactive terminal.");
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try { return (await prompt.question("Confirm these amounts and your treasury obligations. Type CONFIRM to sign locally: ")).trim() === "CONFIRM"; }
        finally { prompt.close(); }
      },
    });
    const slippage = Number(flags["--slippage-bps"] ?? 100);
    if (action === "review") {
      const r = await executor.review(flags["--batch"], slippage);
      console.log(JSON.stringify({ batchId: r.batch.id, input: r.batch.inputAmountBaseUnits, inputAsset: r.batch.asset,
        minimumPdaoBaseUnits: r.record.minimumOutputBaseUnits, maximumFeeLamports: r.record.maximumFeeLamports,
        maximumRentLamports: r.record.maximumRentLamports, funding: r.observation, signingAuthorized: false }, null, 2));
    } else {
      const r = action === "resume" ? await executor.resume(flags["--batch"]) : await executor.execute(flags["--batch"], slippage);
      console.log(JSON.stringify({ batchId: flags["--batch"], state: r.batch?.state ?? (r.pending ? "pending" : "cancelled"),
        signature: r.signature ?? r.batch?.executionRecord?.signature ?? null, receipt: r.batch?.receipt ?? null }, null, 2));
    }
  } finally { await lock.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch(() => { console.error("Treasury command stopped. Check configuration and the original batch; no replacement transaction was created."); process.exitCode = 1; });
