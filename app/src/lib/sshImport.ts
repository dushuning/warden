// 把一条 ssh 命令解析成连接表单能用的字段：主机、端口、用户名、私钥路径、跳板。
// 只做文字解析，不执行任何东西，也不读取私钥内容。
export interface SshTarget {
  /** 来自 ~/.ssh/config 时的主机别名，用作默认的连接名 */
  alias?: string;
  host: string;
  port?: number;
  user?: string | null;
  identityFile?: string | null;
  proxyJump?: string | null;
}

const COMMAND = "ssh";
const URL_PREFIX = "ssh://";
// 这些选项后面跟一个参数，解析目标主机时要一起跳过
const OPTIONS_WITH_VALUE = new Set("bcDEeFIiJLlmOoPpQRSWw".split(""));
const PORT_MIN = 1;
const PORT_MAX = 65535;

/** 按空白拆词；引号可以出现在词的中间（IdentityFile="/keys/my key"），引号里的空白保留 */
function words(text: string): string[] {
  const result: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) result.push(word);
      word = "";
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (started) result.push(word);
  return result;
}

function toPort(value: string | undefined): number | undefined {
  const port = Number(value);
  return Number.isInteger(port) && port >= PORT_MIN && port <= PORT_MAX ? port : undefined;
}

/** `[user@]host[:port]` 或 `ssh://[user@]host[:port]` */
function destination(raw: string): Pick<SshTarget, "host" | "port" | "user"> | null {
  const text = raw.startsWith(URL_PREFIX) ? raw.slice(URL_PREFIX.length).replace(/\/.*$/, "") : raw;
  const at = text.lastIndexOf("@");
  const user = at > 0 ? text.slice(0, at) : undefined;
  let host = at >= 0 ? text.slice(at + 1) : text;
  let port: number | undefined;
  // IPv6 地址本身带冒号，只有写成 [addr]:port 时才拆端口
  const bracketed = host.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    host = bracketed[1];
    port = toPort(bracketed[2]);
  } else if (host.split(":").length === 2) {
    const [name, suffix] = host.split(":");
    host = name;
    port = toPort(suffix);
  }
  return host ? { host, port, user } : null;
}

/**
 * 解析 `ssh -p 2222 -i ~/.ssh/id_ed25519 -J bastion deploy@10.0.1.30` 这样的命令。
 * 必须以 ssh 开头才算：免得把正在输入的普通文字当成命令。解析不出目标主机时返回 null。
 */
export function parseSshCommand(text: string): SshTarget | null {
  const tokens = words(text.trim());
  if (tokens.shift() !== COMMAND) return null;
  const target: Partial<SshTarget> = {};
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token.startsWith("-")) {
      const parsed = destination(token);
      if (!parsed) return null;
      // 命令行上的 -p、-l 优先于写在目标里的端口和用户
      return {
        host: parsed.host,
        port: target.port ?? parsed.port,
        user: target.user ?? parsed.user,
        identityFile: target.identityFile,
        proxyJump: target.proxyJump,
      };
    }
    const flag = token[1];
    if (!flag || !OPTIONS_WITH_VALUE.has(flag)) continue;
    // 参数可以紧跟在选项后面（-p2222），也可以是下一个词
    const value = token.length > 2 ? token.slice(2) : tokens[++index];
    if (value === undefined) return null;
    if (flag === "p") target.port = toPort(value);
    else if (flag === "l") target.user = value;
    else if (flag === "i") target.identityFile = value;
    else if (flag === "J") target.proxyJump = value;
    else if (flag === "o") {
      const [key, setting] = value.split("=");
      const name = key.toLowerCase();
      if (name === "port") target.port = toPort(setting);
      else if (name === "user") target.user = setting;
      else if (name === "identityfile") target.identityFile = setting;
      else if (name === "proxyjump") target.proxyJump = setting;
    }
  }
  return null;
}

/** 跳板的写法是 `[user@]host[:port]`，多级用逗号隔开；表单只支持选一条已有连接，取第一级的主机名 */
export function jumpHost(proxyJump: string): string {
  return destination(proxyJump.split(",")[0])?.host ?? proxyJump;
}
