// 设置页“关于”里显示的版本，出处是 app/package.json。
import metadata from "../../package.json";

export const APP_VERSION: string = metadata.version;
