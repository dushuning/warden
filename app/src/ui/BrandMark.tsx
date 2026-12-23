// 使用同一份完整彩色标识，避免侧栏、锁屏分别拼装后出现比例或配色偏差。
import { Show } from "solid-js";
import mark from "../assets/brand/warden.svg";

const SIZE = { sm: "h-8 w-8", lg: "h-16 w-16" } as const;
// 描边动画要知道路径大约多长：盾牌轮廓和字母 W 的长度（按 128 的画布量出，略取大一点）。
const SHIELD_LENGTH = 230;
const LETTER_LENGTH = 130;
const NODE_COLOR = "#34D399";

/**
 * 全彩资产不着色，保留蓝色守护边界与薄荷色通行节点。
 * animated 只给锁屏用：出现时盾牌和 W 描画出来，顶上的通行节点缓慢呼吸，表示“在等你解锁”。
 * 侧栏里的小标识保持静止——常驻在导航里的东西一直动会分散注意力。图形与 assets/brand/warden.svg 相同。
 */
export function BrandMark(props: { size: keyof typeof SIZE; animated?: boolean }) {
  return (
    <Show
      when={props.animated}
      fallback={
        <img src={mark} alt="" draggable={false} class={`shrink-0 ${SIZE[props.size]}`} />
      }
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 128 128"
        fill="none"
        aria-hidden="true"
        class={`anim-mark shrink-0 ${SIZE[props.size]}`}
      >
        <defs>
          <linearGradient id="brand-surface" x1="18" y1="6" x2="112" y2="128" gradientUnits="userSpaceOnUse">
            <stop stop-color="#167CF5" />
            <stop offset="1" stop-color="#1747B9" />
          </linearGradient>
        </defs>
        <rect width="128" height="128" rx="28" fill="url(#brand-surface)" />
        <path
          class="anim-draw"
          style={{ "--draw-length": String(SHIELD_LENGTH) }}
          d="M54 25 35 33v29c0 19 12 32 29 41 17-9 29-22 29-41V33l-19-8"
          stroke="white"
          stroke-opacity=".8"
          stroke-width="5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          class="anim-draw"
          style={{ "--draw-length": String(LETTER_LENGTH), "animation-delay": "120ms" }}
          d="m45 48 8 29 11-15 11 15 8-29"
          stroke="white"
          stroke-width="7"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        {/* 通行节点的绿色与侧栏“网关在线”的状态点同一色系；原来的浅薄荷色在蓝底上偏淡 */}
        <circle class="anim-node" cx="64" cy="23" r="5" fill={NODE_COLOR} />
      </svg>
    </Show>
  );
}
