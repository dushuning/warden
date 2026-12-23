// 单色图标：把 SVG 当蒙版，颜色跟随文字颜色类（text-*），深浅色不用各备一份图。
export function Icon(props: { src: string; class?: string }) {
  const mask = () => `url("${props.src}") center / contain no-repeat`;
  return (
    <span
      aria-hidden="true"
      class={`inline-block shrink-0 bg-current ${props.class ?? ""}`}
      style={{ mask: mask(), "-webkit-mask": mask() }}
    />
  );
}
