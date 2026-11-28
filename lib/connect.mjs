// Double-hop SSH helper (local -> jump host via `ssh -W` -> target via ssh2).

import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("ssh2");

function proxySocket(jumpHost, targetHost, targetPort, onStderr) {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-W",
    `${targetHost}:${targetPort}`,
    jumpHost,
  ];
  const sshBin = process.env.REMOTE_SSH_BIN || "ssh";
  const child = spawn(sshBin, args, { stdio: ["pipe", "pipe", "pipe"] });
  let stderrBuf = "";
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
    if (onStderr) onStderr(d.toString());
  });

  const sock = Duplex.from({ readable: child.stdout, writable: child.stdin });
  sock.on("close", () => {
    try {
      child.kill();
    } catch {
      /* already exited */
    }
  });
  Object.defineProperty(sock, "getStderr", { value: () => stderrBuf });
  child.on("error", (err) => sock.destroy(err));
  return sock;
}

// Establish an ssh2 connection to the target through the jump host.
// `auth`: { password } or { privateKey, passphrase? }
// `target`: { jumpHost, targetHost, targetUser, targetPort }
export function connectTarget(auth = {}, target) {
  const { jumpHost, targetHost, targetUser, targetPort = 22 } = target;
  return new Promise((resolve, reject) => {
    const sock = proxySocket(jumpHost, targetHost, targetPort);
    const conn = new Client();
    conn.on("ready", () => resolve(conn));
    conn.on("error", (err) => {
      const extra = sock.getStderr ? sock.getStderr() : "";
      reject(new Error(`${err.message}${extra ? `\n[ssh -W] ${extra}` : ""}`));
    });
    const cfg = {
      sock,
      username: targetUser,
      readyTimeout: 30000,
    };
    if (auth.password) {
      cfg.password = auth.password;
      cfg.tryKeyboard = true;
      conn.on("keyboard-interactive", (_n, _i, _il, _p, finish) =>
        finish([auth.password]),
      );
    } else if (auth.privateKey) {
      cfg.privateKey = auth.privateKey;
      if (auth.passphrase) cfg.passphrase = auth.passphrase;
    }
    conn.connect(cfg);
  });
}
