// 界面自己的少量本地状态（引导是否看过、已读到哪条拒绝记录）。接口保持异步的 getItem / setItem，
// 与迁移过来的调用方写法一致；底下是 WebView 的本地存储，与保险箱无关。
export const Storage = {
  async getItem(key: string): Promise<string | null> {
    return localStorage.getItem(key);
  },
  async setItem(key: string, value: string): Promise<void> {
    localStorage.setItem(key, value);
  },
};
