// 界面文案的入口：按当前语言选一份。组件只从这里取文案，不直接引用某一种语言的文件。
// 两份文案的结构由类型检查保证一致（见 messages/shape.ts），所以这里按中文版的类型导出，
// 调用方不用关心现在是哪种语言。
import { LANGUAGE } from "./language";
import * as en from "./messages/en";
import * as zh from "./messages/zh";

const chosen = (LANGUAGE === "en" ? en : zh) as typeof zh;

export const uiMessages = chosen.uiMessages;
export const auditMessages = chosen.auditMessages;
export const connectionMessages = chosen.connectionMessages;
export const tokenMessages = chosen.tokenMessages;
export const guideMessages = chosen.guideMessages;
export const securityMessages = chosen.securityMessages;
export const unlockMessages = chosen.unlockMessages;
export const settingsMessages = chosen.settingsMessages;
export const requestMessages = chosen.requestMessages;
export const activityMessages = chosen.activityMessages;
export const approvalMessages = chosen.approvalMessages;
export const workflowMessages = chosen.workflowMessages;
export const reviewMessages = chosen.reviewMessages;
export const shellMessages = chosen.shellMessages;
export const updateMessages = chosen.updateMessages;
