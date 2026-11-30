// 提示状态文件用于描述顶部浮层提示的文案与视觉语气，解决复制动作需要统一反馈结构的问题。

export type FeedbackTone = 'success' | 'error';

export interface FeedbackNotice {
  tone: FeedbackTone;
  message: string;
}

// finishReportedAction 在界面事件出口消费已由工作区展示的失败，阻止重复的未处理拒绝。
export function finishReportedAction(action: Promise<unknown>): void {
  void action.catch(() => {
    // 工作区已保留失败原因；这里结束事件，不继续成功路径。
  });
}

// feedbackDuration 根据提示语气返回自动消失时长。
export function feedbackDuration(tone: FeedbackTone): number {
  return tone === 'error' ? 3200 : 2200;
}
