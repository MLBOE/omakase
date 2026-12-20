import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { envelope, sandbox, stub, verdict } from "./support.mjs";

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("legacy and JSON settings accept loopback, IPv6 and LAN HTTP without connecting", async (t) => {
  const s = sandbox(t);
  for (const host of ["localhost", "[::1]", "127.0.0.1", "review-gateway.lan"]) {
    const endpoint = `http://${host}:8123`;
    writeFileSync(
      s.cfg,
      JSON.stringify({
        provider: "genai",
        endpoint,
        model: "fixture",
        api_key_env: "FIXTURE",
      }),
    );
    assert.match(await s.launch("", { args: ["--check-config"] }), /No request sent/);
    assert.match(
      await s.launch("", {
        args: ["--check-config"],
        env: {
          OMAKASE_CONFIG: undefined,
          AGY_LLM_GATEWAY_URL: endpoint,
          AGY_LLM_GATEWAY_API_KEY: "synthetic",
        },
      }),
      /No request sent/,
    );
  }
});

for (const wire of ["genai", "openai-responses"])
  test(`${wire} HTTP proxy env routes a review and NO_PROXY bypasses it`, async (t) => {
    const s = await stub(t, wire);
    const seen = [];
    const proxyPort = await listen(
      t,
      createServer((req, res) => {
        seen.push({ url: req.url, auth: req.headers.authorization });
        req.resume();
        res.end(JSON.stringify(envelope(wire, [verdict("deny")])));
      }),
    );
    const http_proxy = `http://127.0.0.1:${proxyPort}`;
    assert.equal(JSON.parse(await s.launch(s.event(), { env: { http_proxy } })).decision, "deny");
    assert.equal(seen.length, 1);
    if (wire === "openai-responses") assert.equal(seen[0].url, `${s.config.endpoint}/v1/responses`);
    else assert.ok(seen[0].url.startsWith(`${s.config.endpoint}/v1beta/`));
    assert.equal(seen[0].auth, "Bearer synthetic");
    assert.equal(s.requests.length, 0);

    const output = await s.launch(s.event(), { env: { http_proxy, NO_PROXY: "127.0.0.1" } });
    assert.equal(JSON.parse(output).decision, "auto_approve");
    assert.equal(seen.length, 1);
    assert.equal(s.requests.length, 1);
  });

test("symlinked CA validates offline and HTTPS proxy uses CONNECT without forwarding bearer headers", async (t) => {
  const s = sandbox(t);
  const cert = join(s.root, "ca.pem");
  const key = join(s.root, "local-tls-key");
  const ca = join(s.root, "linked-ca");
  execFileSync(
    "/usr/bin/openssl",
    [
      "req",
      "-new",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  symlinkSync(cert, ca);
  const originRequests = [];
  const originPort = await listen(
    t,
    createTlsServer(
      {
        key: readFileSync(key),
        cert: readFileSync(cert),
      },
      (req, res) => {
        originRequests.push(req.headers);
        req.resume();
        const wire = req.url === "/v1/responses" ? "openai-responses" : "genai";
        res.end(JSON.stringify(envelope(wire, [verdict()])));
      },
    ),
  );
  const tunnelRequests = [];
  const proxy = createServer((_req, res) => res.writeHead(400).end());
  proxy.on("connect", (req, downstream, head) => {
    tunnelRequests.push(req.headers);
    if (req.url !== `127.0.0.1:${originPort}`) return downstream.destroy();
    const upstream = connect(originPort, "127.0.0.1", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(downstream);
      downstream.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      downstream.destroy();
    };
    upstream.on("error", close);
    downstream.on("error", close);
    upstream.once("close", close);
    downstream.once("close", close);
  });
  const proxyPort = await listen(t, proxy);
  const endpoint = `https://127.0.0.1:${originPort}`;
  const https_proxy = `http://proxy-fixture:synthetic@127.0.0.1:${proxyPort}`;
  const config = { provider: "genai", endpoint, model: "fixture", api_key_env: "FIXTURE", ca_cert: ca };
  const legacy = {
    OMAKASE_CONFIG: undefined,
    AGY_LLM_GATEWAY_URL: endpoint,
    AGY_LLM_GATEWAY_API_KEY: "synthetic",
    AGY_LLM_GATEWAY_CA_CERT: ca,
  };
  const providers = ["genai", "openai-responses", "legacy"];
  for (const provider of providers) {
    const env = provider === "legacy" ? { ...legacy, https_proxy } : { https_proxy };
    if (provider !== "legacy") writeFileSync(s.cfg, JSON.stringify({ ...config, provider }));
    const count = originRequests.length;
    assert.match(await s.launch("", { args: ["--check-config"], env }), /No request sent/);
    assert.equal(originRequests.length, count);
    assert.equal(JSON.parse(await s.launch(s.event(), { env })).decision, "auto_approve");
    assert.equal(originRequests.length, count + 1);
  }
  assert.equal(tunnelRequests.length, 3);
  for (const record of tunnelRequests) {
    assert.match(record["proxy-authorization"], /^Basic /);
    assert.equal(record.authorization, undefined);
  }
  for (const record of originRequests) {
    assert.equal(record.authorization, "Bearer synthetic");
    assert.equal(record["proxy-authorization"], undefined);
  }

  writeFileSync(cert, "synthetic-invalid-ca");
  for (const provider of providers) {
    const env = provider === "legacy" ? legacy : {};
    if (provider !== "legacy") writeFileSync(s.cfg, JSON.stringify({ ...config, provider }));
    await assert.rejects(s.launch("", { args: ["--check-config"], env }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /CA certificate/);
      assert.doesNotMatch(error.stderr, /linked-ca|synthetic-invalid-ca/);
      return true;
    });
  }
  assert.equal(originRequests.length, 3);
});
