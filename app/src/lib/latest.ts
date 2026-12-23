// 只认最后发出的那次请求：并发的筛选、翻页、自动刷新里，慢的旧响应回来时直接丢弃。
// 用法：const begin = latestOnly(); 每次请求前 const isCurrent = begin(); 拿到响应后 if (!isCurrent()) return;
export function latestOnly(): () => () => boolean {
  let generation = 0;
  return () => {
    const mine = ++generation;
    return () => mine === generation;
  };
}
