// 另一种语言的文案要和中文版“形状相同”：同样的键、同样的函数参数、同样长度的列表，
// 只有文字本身可以不同。中文版用 as const 声明，类型里每句话都是字面量；这里把字面量放宽成
// string，其余结构原样保留，用来检查英文版有没有漏项或多项。
export type SameShape<T> = T extends string
  ? string
  : T extends number | boolean | null | undefined
    ? T
    : T extends (...args: infer A) => infer R
      ? (...args: A) => SameShape<R>
      : T extends readonly unknown[]
        ? { readonly [K in keyof T]: SameShape<T[K]> }
        : T extends object
          ? { readonly [K in keyof T]: SameShape<T[K]> }
          : T;
