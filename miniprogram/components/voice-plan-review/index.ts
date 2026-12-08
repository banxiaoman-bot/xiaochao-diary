import { repository } from '../../services/repository';
import type { Task } from '../../types/models';
import { localDate, localTime, taskSchedule } from '../../utils/domain';
import { extractVoicePlans } from '../../utils/voice-plans';

interface Suggestion {
  requestId: string;
  title: string;
  taskDate: string;
  time: string;
  timePeriod: string;
  added: boolean;
  selected: boolean;
}

type FieldEvent = WechatMiniprogram.CustomEvent<{ value: string }, {}, { index: number }>;
type SelectionEvent = WechatMiniprogram.CustomEvent<{ value: string[] }>;

function planRequestId(reviewId: string, source: string): string {
  // A repeat extraction of the same sentence in this review uses the same request ID.
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  }
  return `${reviewId}-plan-${(hash >>> 0).toString(36)}`;
}

function addedSuggestion(task: Task): Suggestion {
  return {
    requestId: task.clientRequestId, title: task.title, taskDate: task.taskDate || '',
    time: task.dueAt ? localTime(task.dueAt) : '', timePeriod: task.timePeriod || '',
    added: true, selected: false
  };
}

Component({
  options: { styleIsolation: 'apply-shared' },
  properties: {
    reviewId: { type: String, value: '' },
    text: { type: String, value: '' }
  },
  data: { suggestions: [] as Suggestion[], selectedCount: 0, hasPending: false, message: '' },
  lifetimes: {
    attached() {
      const existing = new Map(repository.listTasks(true).map(task => [task.clientRequestId, task]));
      const suggestions = extractVoicePlans(this.properties.text).map(({ source, ...plan }) => {
        const requestId = planRequestId(this.properties.reviewId, source);
        const task = existing.get(requestId);
        return task ? addedSuggestion(task) : { ...plan, requestId, added: false, selected: true };
      });
      this.setSuggestions(suggestions);
    }
  },
  methods: {
    close() { this.triggerEvent('close'); },
    changeSelection(event: SelectionEvent) {
      const selected = new Set(event.detail.value);
      this.setSuggestions(this.data.suggestions.map(item =>
        item.added ? item : { ...item, selected: selected.has(item.requestId) }
      ));
    },
    setSuggestions(suggestions: Suggestion[]) {
      const pending = suggestions.filter(item => !item.added);
      this.setData({
        suggestions, hasPending: pending.length > 0,
        selectedCount: pending.filter(item => item.selected).length, message: ''
      });
    },
    editTitle(event: FieldEvent) {
      this.updateSuggestion(event.currentTarget.dataset.index, { title: event.detail.value });
    },
    editDate(event: FieldEvent) {
      this.updateSuggestion(event.currentTarget.dataset.index, { taskDate: event.detail.value });
    },
    editTime(event: FieldEvent) {
      this.updateSuggestion(event.currentTarget.dataset.index, { time: event.detail.value });
    },
    updateSuggestion(index: number, changes: Partial<Pick<Suggestion, 'title' | 'taskDate' | 'time'>>) {
      const item = this.data.suggestions[index];
      if (!item || item.added) return;
      const suggestions = [...this.data.suggestions];
      suggestions[index] = { ...item, ...changes };
      this.setData({ suggestions, message: '' });
    },
    addSelectedPlans() {
      const selected = this.data.suggestions.filter(item => item.selected && !item.added);
      if (!selected.length) return;

      const inputs = [];
      for (const item of selected) {
        const title = item.title.trim();
        if (!title) {
          this.setData({ message: '请填写已勾选待办的内容。' });
          return;
        }
        const date = new Date(`${item.taskDate}T12:00:00`);
        const schedule = taskSchedule(item.taskDate, item.time, item.timePeriod);
        if (localDate(date) !== item.taskDate || (item.time && !Number.isFinite(schedule.dueAt))) {
          this.setData({ message: '请检查已勾选待办的日期和时间。' });
          return;
        }
        inputs.push({ ...schedule, title, clientRequestId: item.requestId });
      }

      try {
        const { tasks, addedCount } = repository.addTasksOnce(inputs);
        const saved = new Map(tasks.map(task => [task.clientRequestId, addedSuggestion(task)]));
        this.setSuggestions(this.data.suggestions.map(item => saved.get(item.requestId) ?? item));
        wx.showToast({ title: addedCount ? `已加入 ${addedCount} 条计划` : '所选待办已加入', icon: 'success' });
      } catch {
        this.setData({ message: '待办保存失败，请重试。' });
      }
    }
  }
});
