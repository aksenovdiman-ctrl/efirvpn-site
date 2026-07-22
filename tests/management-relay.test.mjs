import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";


async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}


test("bridge preserves chisel-v3 binary frames in both directions", async (context) => {
  const upstreamHttp = createServer();
  const upstreamWss = new WebSocketServer({
    server: upstreamHttp,
    // Match Railway: Chisel sees the request header, but the edge omits the
    // Sec-WebSocket-Protocol response header.
    handleProtocols: () => false,
  });
  upstreamWss.on("connection", (socket) => {
    socket.send(Buffer.from("SSH-chisel-v3-server"));
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  const upstreamPort = await listen(upstreamHttp);
  process.env.EFIR_RELAY_UPSTREAM = `ws://127.0.0.1:${upstreamPort}/`;

  const { default: bridge } = await import(
    `../api/management-relay.js?test=${Date.now()}`
  );
  const bridgePort = await listen(bridge);

  context.after(async () => {
    upstreamWss.close();
    bridge.close();
    upstreamHttp.close();
  });

  const client = new WebSocket(
    `ws://127.0.0.1:${bridgePort}/api/management-relay`,
    "chisel-v3"
  );
  await once(client, "open");
  const [banner] = await once(client, "message");
  assert.equal(banner.toString(), "SSH-chisel-v3-server");

  client.send(Buffer.from([0, 1, 2, 255]));
  const [echo] = await once(client, "message");
  assert.deepEqual(Buffer.from(echo), Buffer.from([0, 1, 2, 255]));
  client.close();
});


test("bridge rejects requests without the chisel subprotocol", async () => {
  process.env.EFIR_RELAY_UPSTREAM = "ws://127.0.0.1:9/";
  const { default: bridge } = await import(
    `../api/management-relay.js?reject=${Date.now()}`
  );
  const bridgePort = await listen(bridge);

  const response = await fetch(`http://127.0.0.1:${bridgePort}/api/management-relay`);
  assert.equal(response.status, 426);
  assert.equal((await response.json()).error, "websocket_required");
  bridge.close();
});
