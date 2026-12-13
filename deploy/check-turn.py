import base64
import http.client
import json
import os
import socket
import ssl
import sys
import uuid
from pathlib import Path

origin = "https://voiddrop.ru"
local = len(sys.argv) > 1
host, port = ("api.voiddrop.ru", 443) if not local else sys.argv[1].rsplit(":", 1)
port = int(port)
fixed_headers = {"Host": host, "Origin": origin}
if local:
    lines = Path(sys.argv[2]).read_text().splitlines()
    fixed_headers["X-VoidDrop-Turn-Proxy"] = next(
        line.split("=", 1)[1] for line in lines if line.startswith("TURN_PROXY_TOKEN=")
    )

def connect():
    sock = socket.create_connection(("127.0.0.1", port), timeout=6)
    if not local:
        sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
    return sock

def turn_request(room, token=None):
    headers = dict(fixed_headers)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = http.client.HTTPConnection(host, port, timeout=6)
    request.sock = connect()
    try:
        request.request("GET", f"/api/turn-credentials?room_id={room}", headers=headers)
        reply = request.getresponse()
        return reply.status, reply.read()
    finally:
        request.close()

room = str(uuid.uuid4())
with connect() as connection:
    key = base64.b64encode(os.urandom(16)).decode()
    websocket_path = f"/ws/{room}?turn=1"
    request = (
        f"GET {websocket_path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n"
        f"Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    connection.sendall(request.encode())
    with connection.makefile("rb") as response:
        first_line = response.readline()
        assert first_line.startswith(b"HTTP/1.1 101 "), "WebSocket upgrade failed"
        while response.readline() not in (b"\r\n", b""):
            pass
        head = response.read(2)
        assert head[0] == 0x81 and 0 < head[1] < 126, "Missing TURN session message"
        session = response.read(head[1]).decode()
        prefix, token = session.split(":", 1)
        assert prefix == "turn-session" and uuid.UUID(token).version == 4
        assert turn_request(room)[0] == 401, "TURN requires socket session"
        assert turn_request(uuid.uuid4(), token)[0] == 403, "TURN room isolation"
        status, payload = turn_request(room, token)
        assert status == 200, f"TURN credential request returned {status}"
        credentials = json.loads(payload)
        assert credentials["username"] and credentials["credential"] and credentials["urls"] and all(url.count("transport=") == 1 for url in credentials["urls"])
print("TURN session, room isolation and credentials verified")
