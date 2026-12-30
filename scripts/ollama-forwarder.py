#!/usr/bin/env python3
"""Forward the Compose bridge gateway port to host loopback Ollama.

Consumer: scripts/up.sh. Binds only the bridge gateway address given as
argv[1], so Ollama stays unreachable from the LAN while containers on
the Compose bridge can use the default host.docker.internal endpoint.
"""
import socket
import sys
import threading


def pump(src, dst, done):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    try:
        dst.shutdown(socket.SHUT_WR)
    except OSError:
        pass
    # Close both sockets once both directions finish, otherwise every
    # forwarded connection leaks two file descriptors until accept
    # fails with EMFILE and local models disappear.
    with done["lock"]:
        done["count"] += 1
        last = done["count"] == 2
    if last:
        for sock in (src, dst):
            try:
                sock.close()
            except OSError:
                pass


def main():
    bind_host, bind_port = sys.argv[1], int(sys.argv[2])
    target_host, target_port = sys.argv[3], int(sys.argv[4])
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((bind_host, bind_port))
    server.listen(64)
    while True:
        client, _ = server.accept()
        try:
            upstream = socket.create_connection((target_host, target_port))
        except OSError:
            client.close()
            continue
        done = {"count": 0, "lock": threading.Lock()}
        threading.Thread(
            target=pump, args=(client, upstream, done), daemon=True
        ).start()
        threading.Thread(
            target=pump, args=(upstream, client, done), daemon=True
        ).start()


if __name__ == "__main__":
    main()
