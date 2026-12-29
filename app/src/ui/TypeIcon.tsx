// 连接类型的图标：彩色圆角方块里一个白色线性图标（像系统设置里各项前面的那种）。
import iconDatabase from "../assets/icons/connections.svg";
import iconRedis from "../assets/icons/redis.svg";
import iconTerminal from "../assets/icons/terminal.svg";
import { Icon } from "./Icon";

// 颜色取各家常见的品牌色系，但压暗一点，和系统强调色并排不刺眼
const STYLE: Record<string, { icon: string; bg: string }> = {
  mysql: { icon: iconDatabase, bg: "bg-[#2f6fde]" },
  mariadb: { icon: iconDatabase, bg: "bg-[#795548]" },
  postgres: { icon: iconDatabase, bg: "bg-[#336791]" },
  sqlserver: { icon: iconDatabase, bg: "bg-[#a4373a]" },
  sqlite: { icon: iconDatabase, bg: "bg-[#287ca6]" },
  mongodb: { icon: iconDatabase, bg: "bg-[#22864a]" },
  clickhouse: { icon: iconDatabase, bg: "bg-[#9b7a12]" },
  elasticsearch: { icon: iconDatabase, bg: "bg-[#197c87]" },
  opensearch: { icon: iconDatabase, bg: "bg-[#3759a0]" },
  redis: { icon: iconRedis, bg: "bg-[#d6453d]" },
  http: { icon: iconTerminal, bg: "bg-[#5b5bd6]" },
  ssh: { icon: iconTerminal, bg: "bg-[#4b5563]" },
};
const FALLBACK = { icon: iconDatabase, bg: "bg-zinc-500" };

const SIZE = {
  md: { box: "h-7 w-7 rounded-[7px]", icon: "h-4 w-4" },
  sm: { box: "h-5 w-5 rounded-[5px]", icon: "h-3 w-3" },
};

export function TypeIcon(props: { type: string; size?: "md" | "sm" }) {
  const style = () => STYLE[props.type] ?? FALLBACK;
  const size = () => SIZE[props.size ?? "md"];
  return (
    <div class={`flex shrink-0 saturate-75 items-center justify-center ${size().box} ${style().bg}`}>
      <Icon src={style().icon} class={`${size().icon} text-white`} />
    </div>
  );
}
