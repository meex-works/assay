// The gRPC channel's HTTP/2 window (src/feeds.ts GRPC_OPTIONS, 12-27): at Node's default 64 KB the stream couldn't keep
// up with pump.fun's volume and fell further behind every minute. A smaller window brings that back.
import { test } from "node:test";
import assert from "node:assert/strict";

test("the gRPC channel asks for a 16 MB flow-control window, and still takes 64 MB messages", async () => {
  const { GRPC_OPTIONS } = await import("../src/feeds.ts");
  assert.ok(GRPC_OPTIONS["grpc-node.flow_control_window"] >= 16 * 1024 * 1024);
  assert.equal(GRPC_OPTIONS["grpc.max_receive_message_length"], 64 * 1024 * 1024);
});

test("grpc-js still reads that option name (a rename would silently fall back to 64 KB)", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const dir = createRequire(import.meta.url).resolve("@grpc/grpc-js").replace(/index\.js$/, "");
  assert.match(readFileSync(`${dir}transport.js`, "utf8"), /options\['grpc-node\.flow_control_window'\]/);
});
