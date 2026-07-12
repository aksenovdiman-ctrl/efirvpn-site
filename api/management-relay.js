import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";


const PROTOCOL = "chisel-v3";
const RELAY_PATH = "/api/management-relay";
const UPSTREAM = process.env.EFIR_RELAY_UPSTREAM || "wss://api.efirvpn.ru/";
const MAX_CONNECTIONS = 8;
const MAX_QUEUED_BYTES = 1024 * 1024;
const activePairs = new Set();


function rejectUpgrade(socket, status, message) {
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${status}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body
  );
}


function closeSocket(socket, code, reason) {
  const safeCode =
    Number.isInteger(code) &&
    code >= 1000 &&
    code <= 4999 &&
    ![1004, 1005, 1006, 1015].includes(code)
      ? code
      : 1011;
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(safeCode, reason);
  }
}


const server = createServer((request, response) => {
  if (new URL(request.url || "/", "http://localhost").pathname !== RELAY_PATH) {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: "not_found" }));
    return;
  }

  response.writeHead(426, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Upgrade": "websocket",
  });
  response.end(JSON.stringify({ ok: false, error: "websocket_required" }));
});


const websocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  perMessageDeflate: false,
  handleProtocols(protocols) {
    return protocols.has(PROTOCOL) ? PROTOCOL : false;
  },
});


server.on("upgrade", (request, socket, head) => {
  const path = new URL(request.url || "/", "http://localhost").pathname;
  if (path !== RELAY_PATH) {
    rejectUpgrade(socket, "404 Not Found", "not_found");
    return;
  }

  const protocols = String(request.headers["sec-websocket-protocol"] || "")
    .split(",")
    .map((value) => value.trim());
  if (!protocols.includes(PROTOCOL)) {
    rejectUpgrade(socket, "400 Bad Request", "chisel_protocol_required");
    return;
  }
  if (activePairs.size >= MAX_CONNECTIONS) {
    rejectUpgrade(socket, "503 Service Unavailable", "relay_capacity_reached");
    return;
  }

  websocketServer.handleUpgrade(request, socket, head, (client) => {
    websocketServer.emit("connection", client, request);
  });
});


websocketServer.on("connection", (client) => {
  // Railway currently preserves the requested subprotocol header but omits it
  // from the 101 response. Send the required header explicitly so the Chisel
  // server accepts the upgrade without making Node's ws client require an echo.
  const upstream = new WebSocket(UPSTREAM, {
    handshakeTimeout: 15000,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
    headers: { "Sec-WebSocket-Protocol": PROTOCOL },
  });
  const pair = { client, upstream };
  activePairs.add(pair);

  let queuedBytes = 0;
  const queuedMessages = [];
  let closed = false;

  const finish = () => {
    if (closed) {
      return;
    }
    closed = true;
    activePairs.delete(pair);
  };

  client.on("message", (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
      return;
    }
    if (upstream.readyState !== WebSocket.CONNECTING) {
      closeSocket(client, 1011, "upstream_unavailable");
      return;
    }

    queuedBytes += data.length;
    if (queuedBytes > MAX_QUEUED_BYTES) {
      closeSocket(client, 1009, "handshake_queue_limit");
      closeSocket(upstream, 1009, "handshake_queue_limit");
      return;
    }
    queuedMessages.push({ data: Buffer.from(data), isBinary });
  });

  upstream.on("open", () => {
    for (const message of queuedMessages.splice(0)) {
      upstream.send(message.data, { binary: message.isBinary });
    }
    queuedBytes = 0;
  });

  upstream.on("message", (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data, { binary: isBinary });
    }
  });

  client.on("close", (code, reason) => {
    finish();
    closeSocket(upstream, code || 1000, reason.toString().slice(0, 120));
  });
  upstream.on("close", (code, reason) => {
    finish();
    closeSocket(client, code || 1011, reason.toString().slice(0, 120));
  });

  client.on("error", () => {
    finish();
    closeSocket(upstream, 1011, "client_error");
  });
  upstream.on("error", () => {
    finish();
    closeSocket(client, 1011, "upstream_error");
  });
});


export default server;
