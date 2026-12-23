// Protocol fixture helper: assert MCP error codes, not retired REST status conventions.
import assert from "node:assert/strict";
// 只用来发现“卡住”，不是性能指标：本机上单个请求是毫秒级的。
export const REQUEST_TIMEOUT_MS = 15000;
const GATEWAY_LOG_TAIL_LINES = 80;
/**
 * 带超时的 fetch。超时的时候 Node 只抛一个不带任何上下文的 TimeoutError，
 * 在 CI 上看不出是哪一次请求卡住，所以这里把请求的名字和已等待的时间补进错误里。
 */
export async function timedFetch(url, init, label) {
  const started = Date.now();
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new Error(
      `${label}: ${cause.name} after ${Date.now() - started} ms`,
      { cause },
    );
  }
}
/** 失败时把网关日志的末尾打出来：卡住的原因（审计写入失败、请求崩溃等）只有网关自己知道。 */
export function printGatewayLogTail(logs) {
  const tail = logs.trimEnd().split("\n").slice(-GATEWAY_LOG_TAIL_LINES);
  console.error(`--- gateway log (last ${tail.length} lines) ---`);
  console.error(tail.join("\n"));
}
export async function mcpRequest(base, token, method, params = {}) {
  const label = `MCP ${method}${params.name ? " " + params.name : ""}`;
  const response = await timedFetch(
    base + "/mcp",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    label,
  );
  return { status: response.status, value: await response.json() };
}
export async function callMcpTool(
  base,
  token,
  name,
  args = {},
  expectedCode = null,
) {
  const { status, value } = await mcpRequest(base, token, "tools/call", {
    name,
    arguments: args,
  });
  const failure =
    value.error?.data ??
    (value.result?.isError ? value.result.structuredContent : null);
  if (expectedCode) {
    assert(
      failure,
      `${name}: expected ${expectedCode}: ${JSON.stringify(value)}`,
    );
    assert.equal(
      failure.code,
      expectedCode,
      `${name}: ${JSON.stringify(value)}`,
    );
    return failure;
  }
  assert.equal(status, 200, JSON.stringify(value));
  assert(
    !value.error && !value.result?.isError,
    `${name}: ${JSON.stringify(value)}`,
  );
  const result = value.result.structuredContent;
  return name === "list_connections" ? result.result : result;
}
