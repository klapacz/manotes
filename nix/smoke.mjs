import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const executable = path.resolve(process.argv[2]);

const npmInstall = process.argv[3] === "--npm";

const directory = mkdtempSync(path.join(tmpdir(), "manotes package Żółw "));

const key = Buffer.alloc(32, 9);

const token = Buffer.from(
  JSON.stringify({ version: 0, accountId: "smoke-account", graphId: "nix-smoke" }),
).toString("base64url");

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, `/relay/${token}`);
    const { requestId, envelope } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const request = decrypt(envelope, `request:${requestId}`);

    const answerEnvelope = encrypt(
      JSON.stringify({ output: [request], error: null }),
      `answer:${requestId}`,
    );

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ envelope: answerEnvelope }));
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

try {
  const address = server.address();
  assert.ok(address !== null && Object.hasOwn(address, "port"));
  const relayUrl = `http://127.0.0.1:${address.port}/relay/${token}`;

  const run = (args, input) => {
    return new Promise((resolve, reject) => {
      const child = spawn(
        npmInstall ? process.execPath : executable,
        npmInstall ? [executable, ...args] : args,
        {
          cwd: directory,
          // Nix includes Node; npm installations use the user's Node.
          env: npmInstall
            ? { ...process.env, XDG_CONFIG_HOME: directory }
            : {
                HOME: directory,
                XDG_CONFIG_HOME: directory,
                TMPDIR: directory,
                PATH: "/nonexistent",
              },
          timeout: 20_000,
        },
      );

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (status) => {
        try {
          assert.equal(status, 0, `${args.join(" ")}\n${stdout}\n${stderr}`);
          resolve(stdout);
        } catch (error) {
          reject(error);
        }
      });

      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();
    });
  };

  assert.match(await run(["--help"]), /manotes/);
  assert.match(
    await run(["add", "smoke", "--url", relayUrl, "--key", key.toString("base64")]),
    /Saved graph "smoke"\./,
  );
  assert.equal(
    (await run(["url", "--graph", "smoke"])).trim(),
    `http://127.0.0.1:${address.port}/open/nix-smoke`,
  );

  const execute = async (args, input) => {
    return JSON.parse(await run(["execute", "--graph", "smoke", ...args], input));
  };

  const client = await execute([], "Żółw 🐢");
  assert.equal(client.source, "Żółw 🐢");
  assert.equal(client.target._tag, "client");
  assert.equal(client.target.readonly, false);
  assert.deepEqual(await execute(["--target", "client"], "Żółw 🐢"), client);
  const main = await execute(["--target", "main"], "read");
  assert.equal(main.source, "read");
  assert.equal(main.target._tag, "main");
  assert.equal(main.target.readonly, true);

  const scriptPath = path.join(directory, "script with spaces.js");
  writeFileSync(scriptPath, "from-file");
  assert.equal((await execute([scriptPath])).source, "from-file");

  console.log(
    "Installed CLI passed help, shared config add, URL formatting, and encrypted relay execution.",
  );
} finally {
  server.close();
  rmSync(directory, { recursive: true, force: true });
}

function encrypt(plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  return JSON.stringify({
    version: 0,
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

function decrypt(rawEnvelope, aad) {
  const env = JSON.parse(rawEnvelope);
  const iv = Buffer.from(env.iv, "base64");
  const ct = Buffer.from(env.ciphertext, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(ct.subarray(-16));

  return Buffer.concat([decipher.update(ct.subarray(0, -16)), decipher.final()]).toString("utf8");
}
