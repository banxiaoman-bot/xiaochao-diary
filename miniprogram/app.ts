import { checkAutomaticBackup } from './services/automatic-backup';
import { repository } from './services/repository';

App({
  onShow() {
    try {
      repository.advanceOverdueRepeats();
    } catch {
      console.warn('重复计划暂时未续排，下次打开时会重试。');
    }
    void checkAutomaticBackup();
  }
});
