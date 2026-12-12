import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { selectEncoding } from "../src/http/web-assets.ts";

test("静态资源按客户端权重协商，显式禁用不能被通配符覆盖", () => {
  for (const [header, expected] of [
    [undefined, "raw"],
    ["identity", "raw"],
    ["br, gzip, deflate, zstd", "br"],
    ["gzip;q=1, br;q=0.5", "gzip"],
    ["BR;q=0, *;q=1", "gzip"],
    ["br;q=0, gzip;q=0, *;q=1", "raw"],
    ["br;q=0.1,identity;q=1", "raw"],
    ["gzip;q=0, *;q=1", "br"],
  ] as const) assert.equal(selectEncoding(header), expected, header);
});
